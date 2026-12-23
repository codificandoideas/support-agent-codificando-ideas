# API para sistemas de tickets

Cómo un sistema de tickets (o n8n, Make, Zapier) pide cambios al agente y se entera de cómo terminan.
Todo sale de `agente/server.js`; si algo no coincide, manda el código.

Regla de oro: **los webhooks son un aviso, no la fuente de verdad**. Si un aviso no llega (o llega tarde),
consulta `GET /api/change/<id>` cada minuto o dos hasta que el estado sea final
(`approved`, `rejected`, `finished`, `failed` o `expired`).

## Autenticación

`Authorization: Bearer <AGENT_TOKEN>` en `POST /api/change`, `POST /api/publish` y `GET /api/health`
(sin token: `401 { "error": "Falta la contraseña del agente." }`). Si el agente no tiene `AGENT_TOKEN`, solo
acepta acceso local. `GET /api/change/<id>` y aprobar/rechazar no lo piden (los protege el id secreto), pero
sin token `result` y `diff` vienen en `null`, y a los 7 días de decidido el GET devuelve solo
`{ id, status, published, publishing, publishes }` (privacidad del enlace del cliente). Si el sistema de tickets consulta
después, debe mandar el Bearer.

Rechazos antes de mirar la ruta (en este orden):

- `403 { "error": "Host no permitido." }`: `Host` que no es `127.0.0.1:<puerto>`, `localhost:<puerto>` ni el de
  `AGENT_PUBLIC_URL`.
- `403 { "error": "Sin AGENT_TOKEN solo se acepta acceso local." }`: sin `AGENT_TOKEN`, cualquier pedido con
  cabeceras de proxy (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`, `Via`...) o en HTTP/1.0.
- `401 { "error": "Falta la contraseña del agente." }` con `WWW-Authenticate: Basic ...`: falta el token o no coincide; solo en las rutas del operador
  (`/`, `/api/health`, `/api/files`, `/api/change`, `/api/publish`).
- `403 { "success": false, "error": "Origen no permitido." }`: un `POST` con `Origin` distinto del propio agente.
  El servidor del integrador no debe mandar `Origin` (los navegadores siempre lo mandan).

Las rutas se comparan exactas: con querystring (`/api/change?x=1`, `/api/change/<id>?t=1`) la respuesta es
`404 { "error": "Ruta no encontrada." }`.

### Respuestas de nginx

Con la plantilla `deploy/nginx-agente.conf.ejemplo` delante, nginx responde por su cuenta y **en HTML, no en JSON**
(no intentes `JSON.parse` del cuerpo; decide por el código):

- `429`: límite de 20 pedidos por minuto por IP, cuenta compartida entre `/api/change`, `/api/publish` y
  `/api/health`. Sin `nodelay`, lo que pasa del ritmo espera en cola (hasta 20, uno cada 3 s, así que una
  respuesta puede tardar hasta ~60 s más); el `429` llega cuando la cola ya está llena. Trátalo como un `409`
  con `Retry-After: 60`.
- `502`: el agente está caído o reiniciando. Reintenta con el mismo `ref`.
- `504`: el agente no respondió a tiempo (90 s en general; 660 s en aprobar y en `/api/publish`). Consulta
  `GET /api/change/<id>` o reintenta con el mismo `ref`.
- `413`: el cuerpo pasa de 17 MB (`client_max_body_size 17m`).

## POST /api/change

Cuerpo JSON:

| Campo | Obligatorio | Regla |
|---|---|---|
| `instruction` | sí | texto no vacío de hasta 10000 caracteres crudos y 3000 ya limpio (ver abajo) |
| `images` | no | lista de hasta 6 imágenes `{ "base64": "...", "name": "logo.png" }` (forma antigua: `image: {...}`) |
| `ref` | no | `<ticket>#<n>`: texto de 1 a 200 caracteres sin caracteres de control (ver abajo). Si no hay, **omite** el campo: `"ref": null` da `400` |

`ref` identifica un pedido, no el ticket: usa `<ticket>#<n>`, donde `n` sube con cada pedido nuevo del cliente en
ese ticket. Los reintentos técnicos (red, `409` con `Retry-After`, `5xx`, `502`, `504`) reusan el mismo `ref`.
Con solo el id del ticket, un segundo pedido en el mismo ticket se ignoraría sin aviso: un `ref` con un cambio
`approved`, o `finished` con éxito, devuelve `duplicate` hasta que la limpieza lo borra (30 días). Los webhooks
mandan `ref: null` cuando no hubo: no lo reenvíes tal cual.

Limpieza del ticket: el pedido puede llegar tal cual del correo. Antes de usarlo se quitan las líneas citadas
(`> ...`) del bloque final (salvo si hay otras citas más arriba o la línea anterior termina en `:`, como en
`cambia:\n> viejo\npor:\n> nuevo`: ahí son parte del pedido), todo desde el hilo anterior (`El ... escribió:`, `On ... wrote:`, `-----Original Message-----`,
`----- Mensaje original -----` o un par `De:`/`From:` + `Enviado:`/`Sent:`/`Fecha:`/`Date:`), desde una línea de
firma `--`, desde una línea que sea solo una despedida (`Saludos`, `Un saludo`, `Atte.`, `Atentamente`,
`Cordialmente`, `Gracias`, `Muchas gracias`, `Enviado desde mi ...`, con el nombre detrás; no corta si va justo debajo
de una línea que termina en `:` o si más abajo otra línea pide algo: empieza con un verbo de pedido o dice `también`,
`además`, `necesito`, `quiero` o `quisiera`) y la primera línea si es
solo un saludo (`Hola Ana,`, `Buenos días`, `Estimados:`). Si se quitó algo, el estado guarda el texto original en
`rawInstruction`; `instruction` (en el estado y en los avisos) es siempre el pedido limpio. Más de 10000
caracteres crudos, o más de 3000 ya limpio, da el mismo `400` de instrucción.

Imágenes: `base64` puro (sin el prefijo `data:...;base64,`), hasta 2 MB (2 097 152 bytes) cada una ya
decodificada. El tipo sale de los primeros bytes, no del nombre: PNG, JPG, GIF, WEBP, AVIF, ICO o SVG (un SVG
con scripts, eventos, enlaces externos o con otro encoding que UTF-8 se rechaza). `name` solo orienta al modelo.
La solicitud entera puede pesar hasta 16 818 418 bytes (los adjuntos saltados también cuentan para ese tope y
para el de 6).
Adjuntos de correo: un adjunto **con `name`** que no es imagen (PDF, Word...: formato no reconocido y nombre sin
extensión de imagen), pese lo que pese, no rechaza el pedido: se salta y su nota (`El adjunto <nombre> no se
usó: ...`; con `name: ""`, `El adjunto <posición> ...`) va al inicio de `limitations`, también en `not_spanish`,
`needs_details` y `change.failed`. Solo si se saltaron todos y el pedido habla de una imagen ("cambia el logo por
esta imagen", "el logotipo adjunto") sale el `400` de siempre. Una imagen (por formato o por extensión `.jpg`,
`.jpeg`, `.png`, `.gif`, `.webp`, `.avif`, `.ico`, `.svg`, `.heic`, `.heif`) de más de 2 MB o en HEIC/HEIF da el
`400` de siempre aunque vengan otras imágenes válidas, para no usar otra del correo en su lugar: el integrador
debe convertirla a JPG o PNG o reducirla y reenviar. Sin `name`, o con los demás errores de imagen, el `400` es
el de siempre. Una imagen subida que el cambio no usó no queda en el sitio.

Qué hace el agente con cada imagen: la guarda en `assets/uploads/<aleatorio>.<ext>` y le dice al modelo su `name`,
su tamaño y esa ruta. Las PNG, JPG y WEBP además se le **muestran** al modelo (campo `images` de Ollama, base64 sin
`data:`, en el plan y en sus reparaciones; no en la revisión ni la verificación) para que sepa qué es (un logo, la
foto del equipo...) y la ponga donde el cliente pide ("cambia el logo por esta imagen", "pon esta foto en el
banner"). GIF, AVIF, ICO y SVG solo llegan con nombre y ruta. Sigue la regla del agente: reemplaza una imagen que ya
existe; no agrega secciones ni etiquetas nuevas para ponerla. Aprovecha un modelo con visión (`ollama show <modelo>`
lista `vision`; gemma4 la tiene); si el modelo rechaza `images`, el plan se repite solo con el texto.

Respuestas:

- `202 { "id", "statusUrl" }`: aceptado; el cambio corre en segundo plano (2-5 min en CPU).
- `200 { "id", "statusUrl", "duplicate": true }`: ya hay un cambio con ese `ref` pendiente, aprobado o
  terminado con éxito (y sin caducar). Un `ref` cuyo cambio falló, no se pudo (incluidos `not_spanish` y
  `needs_details`), fue rechazado o caducó crea uno nuevo. Los cambios decididos se borran a los 30 días: después,
  el mismo `ref` también crea uno nuevo. El chequeo de duplicado va después de validar los adjuntos: un reenvío
  con el mismo `ref` y una imagen mala recibe el `400` de la imagen, no `duplicate`.
- `400 { "error" }` (las de imágenes traen además `success: false, applied: false`) con uno de estos mensajes:
  - `El cuerpo debe ser JSON válido.`
  - `Envía una instrucción de texto de hasta 3000 caracteres.`
  - `ref debe ser texto de hasta 200 caracteres.`
  - `Envía hasta 6 imágenes en "images".`
  - `Cada imagen debe traer base64 en texto.`
  - `Cada imagen debe pesar menos de 2 MB.`
  - `Cada imagen debe tener como máximo 40 megapíxeles y 10.000 px por lado.` (no aplica a SVG)
  - `Solo se aceptan imágenes PNG, JPG, GIF, WEBP, AVIF, ICO o SVG.`
  - `El SVG trae scripts, eventos o enlaces externos; expórtalo como dibujo simple o súbelo como PNG.`
- `409 { "success": false, "applied": false, "code": "CHANGE_IN_PROGRESS", "error": "Ya hay un cambio en curso." }`
  con cabecera `Retry-After: 60`: el agente hace un cambio a la vez; reintenta pasado ese tiempo.
  **Reenviar el mismo `ref` mientras corre su propio cambio también da este 409, no `duplicate`**: reintenta tras
  `Retry-After` y entonces sí recibirás `duplicate: true`.
- Otros `409 { "success": false, "applied": false, "code"?, "error" }`, **sin** `Retry-After` (los arregla el operador,
  reintentar no sirve): el repo del sitio tiene cambios sin commit (`code: "site_uncommitted"`), está con HEAD separado
  (`"detached_head"`), o el sitio no tiene repo git (sin `code`).
- `409 { "success": false, "applied": false, "code": "site_conflict", "error" }`, **sin** `Retry-After`: el sitio del
  agente y el repo del cliente (`origin/main`, donde suben los devs) divergieron. El agente no toca ninguno de los dos
  hasta que una persona los una (ver RUNBOOK, alta del cliente). Es un aviso **solo para el operador**: no lo
  muestres al cliente ni lo anotes en tickets, mensajes o cambios. El agente lo anota una vez en `historial.jsonl` y
  lo muestra en `GET /api/health` (`checks.site.conflicto`). El puente del portal lee `code`: deja la fila de
  `cambios` en `enviado` (sin cerrarla ni escribir al cliente), la cola de esa empresa queda frenada y reintenta cada
  5 min sin gastar intentos hasta que el operador una los repos; lo deja en su log como `CONFLICTO DEL SITIO`.
- `413 { "error": "La solicitud es demasiado grande." }`.
- `500 { "success": false, "applied": false, "error" }`: error interno (p. ej. `estado.json` dañado).

Con `needs_details` y `not_spanish` (`202` sin intentar nada) el webhook sale en el mismo instante que el `202`
(medido: 0,6-9 ms después), así que puede llegar antes de que el integrador haya guardado el `id`. El receptor debe
aceptar un aviso con un `id` que aún no conoce y buscar el pedido por `ref`.

## GET /api/change/<id>

`200` con `{ id, previewId, status, published, publishing, publishes, instruction, ref, explanation, modifiedFiles, reason, limitations, completedTasks, result, expiresAt, ttlMs, diff }`, o
`404 { "error": "Cambio no encontrado." }`, o `500 { "error" }` si no se pudo leer el estado (sin token el texto
es solo `Error interno.`). Los cambios decididos se borran a los 30 días (y su `ref` queda libre).
`limitations` (lo que no se hizo, p. ej. un adjunto saltado) y `completedTasks` (lo que sí) son listas, vacías si
no hay; van sin token. `published` es `true` (subido al hosting, también si lo cubrió una subida correcta
posterior), `false` (falló la subida) o `null` (no está `approved`, no hay `AGENT_PUBLISH_CMD` o se está subiendo);
`publishing` es `true` mientras se sube este cambio. `publishes` es `false` sin `AGENT_PUBLISH_CMD` (piloto): la página
de revisión dice "Aprobar" y "Aprobado. El equipo lo publicará en tu sitio." en vez de prometer publicar. `ttlMs` es el plazo total de la vista previa
(`AGENT_PENDING_TTL_MS`) mientras está `pending`, si no `null`. `rawInstruction` (solo si se limpió el ticket) está en el estado, no en esta respuesta.
Pedido mixto ("cambia el teléfono a 555-4321 y agrega una sección de testimonios"): la parte que crea algo nuevo
se separa antes del modelo, que solo recibe la otra; `instruction` sigue siendo el pedido completo y cada parte
separada va al inicio de `limitations` (`No se hizo: "<frase>". ...`), también en `change.failed`.

`previewId` (solo mientras está `pending`, si no `null`) es el id de `/preview/<previewId>/` y `/original/<previewId>/`:
sirve para ver, no para decidir, porque los scripts del sitio lo leen en su propia dirección. Con él, esta ruta, aprobar,
rechazar y `/review/` dan `404`; y con el `id` del cambio, `/preview/` y `/original/` dan `404`.

`status`:

| status | Significa | ¿Final? |
|---|---|---|
| `running` | el agente está trabajando (`result` es `null`) | no |
| `pending` | vista previa lista; espera que el cliente apruebe o rechace (`expiresAt` dice hasta cuándo) | no |
| `approved` | aprobado y unido a main (publicado si hay `AGENT_PUBLISH_CMD`) | sí |
| `rejected` | rechazado; `reason` trae el motivo | sí |
| `finished` | terminó sin vista previa: ya cumplido, modo directo o "no se pudo" (mira `result.success`) | sí |
| `failed` | error técnico; `result.error` trae el detalle | sí |
| `expired` | la vista previa caducó sin decisión (72 h por defecto, `AGENT_PENDING_TTL_MS`; un valor de más de 30 días o no finito usa 72 h) | sí |

`result` (con token) es lo que antes devolvía el POST: `success`, `applied`, `status`, `message`/`error`,
`previewUrl`, `reviewUrl`, `expiresAt` (si quedó pendiente), `direct` (modo directo), `seconds` y `httpStatus`
(200 éxito, 422 "no se pudo", 4xx/500 error). `result.status`:

- `pending_approval`: quedó en vista previa.
- `already_satisfied`: el sitio ya cumplía el pedido; no se cambió nada (`success: true`).
- `not_satisfied`: el modelo no logró hacer lo pedido.
- `model_loop`: el modelo se repitió sin avanzar.
- `not_utf8`: el archivo a cambiar no está en UTF-8.
- `not_spanish`: el pedido está en inglés; `message` pide escribirlo en español. No se intentó nada. No cuenta
  si la primera palabra es un verbo en español (`cambia`, `pon`, `agrega`, `añade`, `quita`, `reemplaza`,
  `actualiza`, `elimina`, `borra`, `sube`, `usa`...) y se ignora el texto entre comillas y lo que va tras `:`.
- `needs_details`: el pedido empieza (en sus 3 primeras palabras) con un verbo vago ("mejora la portada",
  "hazla más bonita") y no trae ningún dato concreto ni nombra algo del sitio (título, botón, imagen, logo,
  color, teléfono, sección, pie...), ni `algo: texto` ni "que diga"; `message` pide detalles y `example` muestra
  un pedido bueno. También es `needs_details` un pedido que solo pide cambiar algo genérico sin decir cuál ni a
  qué ("Necesito cambiar una palabra", "cambia un texto", "quiero modificar algo", "cambia el color"); con
  cualquier dato más ("cambia la palabra Hola por Bienvenidos", "cambia el color del botón a azul") pasa. No se
  intentó nada. Ni este ni `not_spanish` cuentan en `GET /api/health` (racha de fallos ni
  `last24h.finished`).
- sin `status`: otro "no se pudo" (revisión o verificación rechazada, plan inválido...) o un fallo técnico.
- En el aviso `change.finished` un éxito sin `status` llega como `applied` (modo directo).

## Aprobar o rechazar

Lo hace normalmente el cliente desde `reviewUrl`. Por API: `POST /api/change/<id>/approve` o
`POST /api/change/<id>/reject` con `{ "reason": "..." }` opcional (hasta 1000 caracteres; cuerpo de más de
4000 bytes: 413). Responde `200 { success, id, status, published }` (al rechazar, también `reason`); `400` al
rechazar si el cuerpo no es JSON válido (`El cuerpo debe ser JSON válido.`) o el motivo no es texto o pasa de 1000
caracteres (`El motivo debe ser texto de hasta 1000 caracteres.`); `404` si no existe; `409` si caducó, ya
se decidió, el sitio cambió (pedirlo de nuevo), la vista previa se actualizó sobre el sitio nuevo (revisarla y
volver a aceptar), el repo del sitio está sucio o con HEAD separado, o hay un cambio en curso (este último con
`Retry-After: 60`); `500` si git falla.

## Webhooks

Con `AGENT_NOTIFY_URL`, el agente manda `POST` con JSON `{ "event", "id", "at", ...campos }`. `ref` va en
todos los de un cambio (`null` si no se envió). Los textos (`error`, `message`) van recortados a la primera
frase, sin rutas del servidor; el detalle está en `GET /api/change/<id>`.

| event | Campos | Cuándo |
|---|---|---|
| `change.pending` | `instruction`, `explanation`, `reviewUrl`, `previewUrl`, `expiresAt`, `limitations`, `completedTasks` | la vista previa está lista: manda `reviewUrl` al cliente |
| `change.pending` + `rebased: true` | los mismos salvo `limitations` y `completedTasks` | al aprobar, main había avanzado: la vista previa se rehízo sobre el sitio actual, el plazo se renovó (si no se pudo guardar, `expiresAt` es el plazo anterior) y el cliente debe volver a revisarla y aceptar |
| `change.finished` | `instruction`, `status` (`already_satisfied`, `applied`...), `message`, `limitations`, `completedTasks` | terminó con éxito sin vista previa |
| `change.not_possible` | `instruction`, `message`, `code` (`result.status` o `not_possible`), `limitations`, `completedTasks` (este no va con `not_spanish`) | el agente no pudo hacer el cambio, o el pedido llegó en inglés (`code: "not_spanish"`) |
| `change.needs_details` | `instruction`, `message`, `example`, `limitations` | el pedido es vago: pide al cliente detalles (`example` es un pedido bueno) |
| `change.failed` | `instruction`, `error`, `code`, `limitations` | error técnico (para el operador) |
| `change.expired` | `instruction` | la vista previa caducó sin decisión |
| `change.approved` | `published` (`true`, `false`, o `null` sin `AGENT_PUBLISH_CMD`) | aprobado; sale **después** de intentar publicar |
| `change.rejected` | `reason` | rechazado. `reason` es el comentario del cliente: úsalo para reabrir el ticket; el agente no rehace el cambio por su cuenta. Sin `AGENT_NOTIFY_URL`, el sistema de tickets no se entera: el motivo queda en `historial.jsonl` y en `estado.json` (30 días; el GET lo devuelve sin token los primeros 7 y con token después) |
| `change.approve_failed` | `code`, `message` | aprobar falló y el cambio sigue `pending` |
| `publish.ok` | `commit` | se subió al hosting |
| `publish.failed` | `commit`, `error`, `code` (solo `publish_interrupted`) | falló la subida al hosting; el cambio sigue aprobado |

Al aprobar, `publish.ok`/`publish.failed` salen antes que su `change.approved` (y también tras un reintento con
`POST /api/publish`, con el id del último aprobado). Al arrancar, si un reinicio cortó la publicación, es al revés:
primero `change.approved { published: false }` (salvo si lo cortado era un reintento con `POST /api/publish`: ese
`change.approved` ya salió al aprobar) y después `publish.failed` con `code: "publish_interrupted"`.
El orden de llegada no está garantizado; los estados del integrador solo avanzan.

`change.expired` lo manda la limpieza, que corre cada minuto: `GET /api/change/<id>` ya dice `expired` en cuanto vence.

Códigos:

| code | Evento | Significa |
|---|---|---|
| `OLLAMA_DOWN` | `change.failed` | el modelo no responde; reencola y reintenta en unos minutos |
| `CHANGE_TIMEOUT` | `change.failed` | el cambio pasó del tope total (`AGENT_CHANGE_TIMEOUT_MS`, 20 min por defecto) y se canceló; el sitio queda como estaba. Pídelo de nuevo, más corto si se repite |
| `DISK_FULL` | `change.failed` | el servidor se quedó sin disco; si fue al guardar el resultado llega después de su `change.pending`, `change.finished` o `change.not_possible` pero no los anula: un `change.pending` previo sigue aprobable (ver abajo) |
| `interrupted` | `change.failed` | el agente se reinició a mitad del cambio; pídelo de nuevo |
| `failed` | `change.failed` | cualquier otro error técnico |
| `not_possible`, `not_satisfied`, `model_loop`, `not_utf8`, `not_spanish` | `change.not_possible` | por qué no se pudo |
| `site_uncommitted` | `change.approve_failed` | el repo del sitio tiene cambios sin commit |
| `detached_head` | `change.approve_failed` | el repo del sitio no está en una rama |
| `site_changed` | `change.approve_failed` | main tocó los mismos archivos: rechazarlo y pedirlo de nuevo |
| `git_error` | `change.approve_failed` | git falló al aprobar |
| `publish_interrupted` | `publish.failed` | un reinicio cortó la subida al hosting |

`DISK_FULL` al guardar el resultado: si antes salió `change.pending`, el estado queda en `pending` sin `result`
y la vista previa se puede aprobar; el mismo `ref` da `duplicate` mientras no caduque. Libera espacio, rechaza ese
id (`POST /api/change/<id>/reject`) y pídelo de nuevo con `<ticket>#<n+1>`. Si no había salido `change.pending`,
queda en `running` hasta el próximo arranque, que lo marca `failed` y avisa `change.failed` con `code: "interrupted"`.

`code` en `change.failed` puede traer otros valores además de los listados: códigos de error del sistema
(p. ej. `ENOENT`, `EACCES`). Trátalos como `failed`.

### Firma, reintento y duplicados

- `AGENT_NOTIFY_SECRET` (16+ caracteres) es obligatoria con `AGENT_NOTIFY_URL`: sin ella el agente no arranca.
  Cada aviso lleva `X-Agente-Firma: sha256=<hex>`: HMAC-SHA256 del cuerpo crudo
  (tal cual llegó, antes de `JSON.parse`) con ese secreto. Compárala en tiempo constante (ejemplo en
  `deploy/agente.env.ejemplo`).
- Cada intento espera hasta 10 s. Si falla (red o respuesta no 2xx) hay **un solo** reintento a los
  `AGENT_NOTIFY_RETRY_MS` (30 s por defecto); si también falla queda `notify_failed` en `historial.jsonl` y el
  cambio sigue igual.
- El reintento repite el mismo cuerpo (mismo `at`) aunque el primero sí haya llegado: descarta duplicados por
  `event` + `id` + `at`. Responde enseguida y procesa después.
- El orden de llegada no está garantizado y un aviso puede perderse: ante la duda, `GET /api/change/<id>`
  hasta un estado final.

## Probar sin el modelo

`deploy/agente-falso.sh` levanta el agente real sobre una copia temporal de `tests/fixtures/sitio`, con un Ollama
simulado (`tests/fakeOllama.js`) en vez del modelo: sirve para probar el portal y el puente sin gemma. Imprime la
URL (`http://localhost:3100`), el token y el secreto de los avisos; `AGENT_NOTIFY_URL=... deploy/agente-falso.sh`
manda los webhooks a tu receptor. Ctrl+C cierra todo y borra la copia. El resultado se elige con el pedido
(se escribe sin comillas; las marcas `ZZ...` solo cuentan en el pedido):

| Pedido | Resultado |
|---|---|
| Cambia el título a Bienvenidos | change.pending (vista previa; se puede aprobar) |
| Cambia el título a Hola ZZYA | change.finished already_satisfied |
| Cambia el título a Hola ZZIMPOSIBLE | change.not_possible not_satisfied |
| Cambia el título a Hola ZZROMPE | change.failed |
| Cambia el título a Hola ZZLENTO | tarda FAKE_SLOW_MS; un segundo POST da 409 + Retry-After (luego change.pending) |
| Mejora el sitio | change.needs_details |
| Necesito cambiar una palabra | change.needs_details |
| Change the title on the home page to Hello | change.not_possible not_spanish |
| Cambia el título a Hola y agrega una sección de testimonios | change.pending con limitations del pedido mixto |

`FAKE_SLOW_MS` vale 90000 por defecto; `AGENT_PENDING_TTL_MS`, 600000 (10 min). Sin `AGENT_PUBLISH_CMD` arranca en
modo piloto, como el real (`publishes: false`, "Aprobar", `published: null`); `AGENT_PUBLISH_CMD=true` simula publicar. El token debe tener al menos 16
caracteres (lo exige `AGENT_PUBLIC_URL`).

## Límites conocidos

- La vista previa no arregla el JS que arma rutas que empiezan con `/` (p. ej. `fetch("/datos.json")`): en
  `/preview/<previewId>/` apuntan a la raíz del agente y fallan, aunque en el sitio publicado funcionen (#26).
