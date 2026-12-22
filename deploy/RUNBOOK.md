# Runbook: agente en un servidor Ubuntu 24.04 (piloto, 1-2 clientes)

Un proceso por cliente (`systemd --user agente@CLIENTE`) en `127.0.0.1:PUERTO`, detrás de nginx con HTTPS en
`agente-CLIENTE.DOMINIO`, y un solo Ollama compartido en `127.0.0.1:11434`. Plantillas en esta carpeta:
`agente.env.ejemplo`, `agente@.service`, `nginx-agente.conf.ejemplo`, `fail2ban-agente.ejemplo`,
`logrotate-agente.ejemplo`, `ollama-override.conf.ejemplo`. Marcadores: CLIENTE, DOMINIO, PUERTO, IP_TICKETS,
IP_MONITOR, USUARIO_HOSTING. Si algo de aquí no coincide con `agente/server.js`, manda el código.

Los pasos van en orden. Los comandos con `sudo` los corre el administrador; los de `agente`, con
`sudo -iu agente` (o por SSH como `agente`). Para `systemctl --user` y `journalctl --user` entra por SSH como
`agente` o usa `sudo systemctl --user -M agente@ ...`: con `sudo -iu` no hay bus de usuario.

## 1) Pedir el servidor

Ubuntu 24.04, mínimo 16 GB de RAM y 8 núcleos, disco SSD.

```sh
lscpu | grep -E 'Model name|^CPU\(s\)|Flags' | cut -c1-120   # núcleos y si tiene avx2
free -g
df -h /
```

Cómo sé que quedó bien: `CPU(s)` ≥ 8, `Mem total` ≥ 15, y ≥ 40 GB libres en `/`.

## 2) Paquetes

```sh
sudo apt update && sudo apt full-upgrade -y
sudo apt install -y git curl rsync openssh-client lftp nginx certbot python3-certbot-nginx fail2ban ufw unattended-upgrades restic
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
sudo dpkg-reconfigure -plow unattended-upgrades   # responder "Sí"
```

Cómo sé que quedó bien: `node -v` da `v22.x` y `which node` da `/usr/bin/node` (el servicio no carga nvm).

## 3) Usuario `agente`

```sh
sudo adduser --disabled-password --gecos "" agente   # sin sudo: no lo agregues a ningún grupo
sudo loginctl enable-linger agente
```

Cómo sé que quedó bien: `loginctl show-user agente -p Linger` da `Linger=yes` y `groups agente` da solo `agente`.

## 4) SSH solo con llave y firewall

Copia tu llave pública a tu usuario (y, si vas a entrar como `agente`, a `/home/agente/.ssh/authorized_keys`).
**Abre otra sesión SSH con la llave y comprueba que entra antes de recargar sshd**; deja la sesión actual abierta.

```sh
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/10-solo-llave.conf
sudo sshd -t && sudo systemctl reload ssh
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
sudo ufw enable
```

Cómo sé que quedó bien: `ssh -o PubkeyAuthentication=no USUARIO@servidor` da `Permission denied (publickey)`, y
`sudo ufw status` muestra solo OpenSSH, 80 y 443.

## 5) Ollama

```sh
curl -fsSL https://ollama.com/install.sh | sh
sudo systemctl edit ollama        # pegar deploy/ollama-override.conf.ejemplo
sudo systemctl restart ollama
ollama pull gemma4:e2b            # el mismo OLLAMA_MODEL de los agente.env
ss -ltnp | grep 11434
```

Cómo sé que quedó bien: `ss` muestra `127.0.0.1:11434` (nunca `0.0.0.0` ni `*`), y `ollama list` lista `gemma4:e2b`.

## 6) El agente

Como `agente` (la unidad usa `WorkingDirectory=%h/agente-local-prueba`, así que clónalo con ese nombre):

```sh
git clone <repo> ~/agente-local-prueba && cd ~/agente-local-prueba
npm ci --omit=dev
```

Como administrador, las librerías del sistema de Chromium; luego, como `agente`, el navegador:

```sh
sudo sh -c 'cd /home/agente/agente-local-prueba && npx playwright install-deps chromium'   # /home/agente es 750: el cd va dentro de sudo
sudo -iu agente sh -c 'cd ~/agente-local-prueba && npx playwright install chromium'
```

Cómo sé que quedó bien: como `agente`, `node -e "require('playwright').chromium.launch().then(b => b.close()).then(() => console.log('ok'))"`
en `~/agente-local-prueba` imprime `ok`.

## 7) Alta del cliente

Como `agente`:

```sh
mkdir -p ~/clientes/CLIENTE/{sitio,backups,previews} && chmod 700 ~/clientes ~/clientes/CLIENTE
cd ~/clientes/CLIENTE/sitio
# copiar aquí el sitio (rsync desde el hosting o desde el repo del cliente), sin secretos:
printf 'wp-config.php\n.env\n*.sql\n' >> .gitignore
git init -b main && git add -A && git commit -m "Sitio inicial"
cp ~/agente-local-prueba/deploy/agente.env.ejemplo ~/clientes/CLIENTE/agente.env
chmod 600 ~/clientes/CLIENTE/agente.env
openssl rand -hex 24   # AGENT_TOKEN=... en agente.env, solo si NO va con el portal de tickets (ver abajo)
```

`sitio` es siempre un clon o una copia: nunca la carpeta del hosting ni el clon de trabajo de un dev. El agente no
arranca si `AGENT_SITE_DIR` no es la raíz de su propio repo git (sin `AGENT_DIRECT_MODE=1`, que con `AGENT_NOTIFY_URL`
tampoco arranca).

En `agente.env`: rutas con `/home/agente/clientes/CLIENTE/...`, `AGENT_PORT=PUERTO` (uno distinto por cliente),
`AGENT_TOKEN=<lo generado>`, `AGENT_PUBLIC_URL=https://agente-CLIENTE.DOMINIO` (solo el origen: con ruta el agente no
arranca) y `AGENT_PENDING_TTL_MS=259200000` si hay tickets.
Con el portal de tickets, token y secreto son los de esa empresa y salen de su fila en `agentes_claves`
(`insert ... returning token, secreto`, ver `puente/README.md` del portal): `AGENT_TOKEN=<token>`,
`AGENT_NOTIFY_SECRET=<secreto>` y `AGENT_NOTIFY_URL=http://127.0.0.1:8787/avisos/<empresa_id>` (uuid en minúsculas).
Nunca el mismo token o secreto para dos clientes: con uno filtrado se podría pedir o aprobar cambios en el sitio de otro. Con 2 clientes en CPU, `OLLAMA_TIMEOUT_MS=600000` en ambos.

Repo del cliente (la versión oficial del sitio: los devs suben ahí y nunca editan el hosting a mano). Con el remote
`origin`, antes de cada cambio el agente hace `git fetch origin main` (tope 5 s; sin red sigue con lo local) y baja lo
nuevo solo por fast-forward. Si el sitio del agente y `origin/main` divergieron, rechaza los cambios nuevos con
`409 site_conflict`, lo anota en `historial.jsonl` y lo marca en `/api/health` (`checks.site.conflicto`); no toca
ninguno de los dos. Sin `origin`, todo sigue como antes.

```sh
ssh-keygen -t ed25519 -N '' -C agente-CLIENTE -f ~/.ssh/repo-CLIENTE   # .pub como deploy key de SOLO LECTURA en el repo
# En ~/.ssh/config: Host repo-CLIENTE / HostName github.com / User git / IdentityFile ~/.ssh/repo-CLIENTE / IdentitiesOnly yes
# Cliente nuevo: en vez de copiar + git init, clonar (deja origin puesto). La carpeta sitio debe estar vacía.
git clone repo-CLIENTE:EMPRESA/SITIO.git ~/clientes/CLIENTE/sitio
# O bien, sitio que ya salió de ese repo (misma historia): solo agregar el remote.
git -C ~/clientes/CLIENTE/sitio remote add origin repo-CLIENTE:EMPRESA/SITIO.git
git -C ~/clientes/CLIENTE/sitio fetch origin main && git -C ~/clientes/CLIENTE/sitio merge --ff-only origin/main
```

Un sitio hecho con `git init` tiene otra historia que el repo: el agente lo vería como divergido (`site_conflict`)
desde el primer pedido.

El agente **no sube** al repo del cliente: no pongas `git push origin main` en `AGENT_PUBLISH_CMD` hasta que Victor
lo habilite para ese cliente (es escribir en un repo ajeno y la deploy key de arriba es de solo lectura). Mientras
tanto, los cambios aprobados por el agente quedan solo en el sitio y en el hosting, así que **todo** push de un dev
posterior a una aprobación deja `site_conflict` y el agente rechaza los pedidos hasta que el operador lo resuelva.
Resolverlo (sin rebase: los commits del agente están anotados en el historial), desde un clon del repo del cliente
en la máquina del operador, con su propia clave de escritura:

```sh
git pull --no-rebase ssh://SERVIDOR/home/agente/clientes/CLIENTE/sitio main   # une lo del agente con lo de los devs
git push origin main   # el próximo pedido baja ese merge por fast-forward y el conflicto se va solo
```

Si eso pasa seguido con un cliente, es la señal para que Victor habilite el push de ese cliente.

Cómo sé que quedó bien: `git -C ~/clientes/CLIENTE/sitio status --short` vacío, `git ls-files | grep -E 'wp-config|\.env|\.sql$'`
vacío, y `ls -l ~/clientes/CLIENTE/agente.env` da `-rw-------`.

## 8) Publicación

Decide el tipo de hosting y usa el ejemplo de `AGENT_PUBLISH_CMD` que toca en `agente.env` (rsync con alias
`hosting-CLIENTE` en `~/.ssh/config`, FTPS con lftp, o git push). Las credenciales van en `~/.ssh` o `~/.netrc` de
`agente` (chmod 600), nunca en el repo.

Con repo del cliente (`origin`) y push apagado, la aprobación no vuelve a mirar `origin` y puede llegar horas después
de la vista previa: si mientras tanto los devs subieron algo, publicar pisaría su trabajo. Antepone este freno al
comando (corre en el sitio; sin red usa el último `origin/main` conocido) y no despliegues por otro lado:
`timeout 5 git fetch -q origin main; git merge-base --is-ancestor origin/main HEAD || { echo 'origin/main avanzó: resolver como site_conflict' >&2; exit 1; }; <el comando de publicación>`.

```sh
cd ~/clientes/CLIENTE/sitio
ssh hosting-CLIENTE true                       # rsync: carga known_hosts y prueba la llave
# Simulacro: el mismo comando con rsync -n -i (o lftp "mirror -R --dry-run ..."): revisa qué subiría y qué borraría.
# Solo el valor: agente.env es formato EnvironmentFile y con ". agente.env" el shell ejecutaría el comando al cargarlo.
AGENT_PUBLISH_CMD=$(sed -n 's/^AGENT_PUBLISH_CMD=//p' ~/clientes/CLIENTE/agente.env)
sh -c "$AGENT_PUBLISH_CMD"; echo "salida=$?"   # prueba real
```

Prueba de fallo: cambia en una copia del comando el destino por uno inexistente (otra carpeta, otro host o una
contraseña mala) y córrelo igual.

Cómo sé que quedó bien: el simulacro no borra nada que solo viva en el hosting, la prueba real da `salida=0` y el
sitio se ve igual, y la prueba de fallo da `salida=` distinto de 0 (si da 0, el agente marcaría como publicado algo
que no subió: con lftp falta `set cmd:fail-exit yes`).

## 9) systemd

Como `agente`:

```sh
mkdir -p ~/.config/systemd/user
ln -s ~/agente-local-prueba/deploy/agente@.service ~/.config/systemd/user/agente@.service
systemctl --user daemon-reload
systemctl --user enable --now agente@CLIENTE
journalctl --user -u agente@CLIENTE -n 50 --no-pager
```

Si no arranca con un error de namespaces (`status=226/NAMESPACE`) por AppArmor de Ubuntu 24.04, quita `PrivateTmp=yes`
de la unidad y anótalo aquí: _(fecha, motivo)_.

Cómo sé que quedó bien: `systemctl --user status agente@CLIENTE` dice `active (running)`, el journal no trae errores y
`curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <AGENT_TOKEN>" http://127.0.0.1:PUERTO/api/health` da `200`.

## 10) DNS y nginx

Crea un registro A (y AAAA si hay IPv6) de `agente-CLIENTE.DOMINIO` hacia la IP del servidor.

```sh
sudo rm /etc/nginx/sites-enabled/default    # su default_server choca con el de la plantilla
echo 'limit_req_zone $binary_remote_addr zone=agente:10m rate=20r/m;' | sudo tee /etc/nginx/conf.d/agente-limites.conf
# Los dos server "default" de la plantilla, una sola vez, en /etc/nginx/sites-available/agente-default;
# el resto, uno por cliente, en /etc/nginx/sites-available/agente-CLIENTE (cambia CLIENTE, DOMINIO y PUERTO).
sudo ln -s /etc/nginx/sites-available/agente-default /etc/nginx/sites-available/agente-CLIENTE /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d agente-CLIENTE.DOMINIO --redirect
sudo chown www-data:adm /var/log/nginx/agente-*.access.log && sudo chmod 640 /var/log/nginx/agente-*.access.log
```

Corre certbot enseguida: hasta entonces el agente responde por HTTP sin cifrar.

Cómo sé que quedó bien: `dig +short agente-CLIENTE.DOMINIO` da la IP del servidor, `nginx -t` dice `test is successful`,
`curl -sI http://agente-CLIENTE.DOMINIO` da `301` a https y `curl -s -D - -o /dev/null https://agente-CLIENTE.DOMINIO/review/x` (GET; el agente no responde HEAD) da `200`
con `strict-transport-security`. `sudo certbot renew --dry-run` termina sin errores.

## 11) fail2ban, logrotate y journald

```sh
# Las dos secciones de deploy/fail2ban-agente.ejemplo en filter.d/agente.conf y jail.d/agente.local (con IP_TICKETS e IP_MONITOR reales)
sudo fail2ban-regex /var/log/nginx/agente-CLIENTE.access.log /etc/fail2ban/filter.d/agente.conf
sudo systemctl reload fail2ban && sudo fail2ban-client status agente
# deploy/logrotate-agente.ejemplo en /etc/logrotate.d/agente; quita /var/log/nginx/*.log de /etc/logrotate.d/nginx
# o deja solo uno de los dos bloques para los logs de nginx (dos reglas sobre el mismo archivo dan error).
sudo logrotate -d /etc/logrotate.conf   # todo junto: así sale el choque con /etc/logrotate.d/nginx si quedó
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nStorage=persistent\nSystemMaxUse=1G\n' | sudo tee /etc/systemd/journald.conf.d/agente.conf
sudo systemctl restart systemd-journald
```

Cómo sé que quedó bien: `fail2ban-client status agente` muestra el jail con el log en `File list`; `logrotate -d` no
trae `error:`; `journalctl --disk-usage` responde y `/var/log/journal` existe.

## 12) Respaldos

restic diario de `/home/agente/clientes` (sitios, respaldos, historial y estado) a un destino **fuera** del servidor.
Guarda la contraseña de restic, las llaves SSH, los `agente.env` y las credenciales del hosting en un gestor de
contraseñas: sin la contraseña de restic el respaldo no sirve.

```sh
# Como agente; RESTIC_REPOSITORY y la contraseña en ~/.config/restic.env (chmod 600)
set -a; . ~/.config/restic.env; set +a
restic init
restic backup ~/clientes && restic forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune
# Diario: crontab -e  →  30 3 * * * set -a; . ~/.config/restic.env; set +a; restic backup ~/clientes -q && restic forget --keep-daily 14 --keep-weekly 8 --keep-monthly 12 --prune -q
restic restore latest --target /tmp/prueba-restic && diff -r ~/clientes/CLIENTE/sitio /tmp/prueba-restic/home/agente/clientes/CLIENTE/sitio && rm -rf /tmp/prueba-restic
```

Cómo sé que quedó bien: `restic snapshots` lista uno de hoy y la restauración de prueba termina sin diferencias.

## 13) Monitor externo

En un monitor fuera del servidor (Uptime Kuma, Better Stack...), por cliente:

- `GET https://agente-CLIENTE.DOMINIO/api/health` con `Authorization: Bearer <AGENT_TOKEN>` cada 60 s; alerta ante
  cualquier respuesta distinta de 200 (503 = Ollama caído o sin el modelo, sitio sin permisos, disco lleno, cambio
  atascado o 3 errores técnicos seguidos).
- Alerta por palabra clave sobre el mismo cuerpo: `"lastOk": false` (campo `checks.publish.lastOk` de `healthReport`;
  la última publicación falló y `checks.publish.lastError` dice por qué). Un hosting caído no da 503: sin esta alerta
  no te enteras.
- `AGENT_NOTIFY_URL` hacia un receptor tuyo (n8n, correo, Telegram) para `change.failed`, `publish.failed` y
  `change.approve_failed` (ver deploy/api-tickets.md). Exige `AGENT_PUBLIC_URL` y `AGENT_NOTIFY_SECRET` (16+
  caracteres): sin ellas el agente no arranca.

Cómo sé que quedó bien: parar Ollama (`sudo systemctl stop ollama`) dispara la alerta en ≤ 2 min; vuelve a arrancarlo.

## 14) Prueba de humo

Desde fuera del servidor (`U=https://agente-CLIENTE.DOMINIO`, `T=<AGENT_TOKEN>`):

```sh
curl -s -o /dev/null -w '%{http_code}\n' $U/api/health                                    # 401
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $T" $U/api/health       # 200
curl -sk -o /dev/null -w '%{http_code}\n' --resolve otro.DOMINIO:443:IP_SERVIDOR https://otro.DOMINIO/   # 000: handshake rechazado
curl -s -o /dev/null -w '%{http_code}\n' -H 'Host: otro' http://IP_SERVIDOR/               # 000: conexión cerrada (444)
head -c 18000000 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $T" -H 'Content-Type: application/json' --data-binary @- $U/api/change   # 413
for i in $(seq 11); do curl -s -o /dev/null -H 'Authorization: Bearer malo' $U/api/health; done   # desde una IP que no esté en ignoreip
sudo fail2ban-client status agente      # la IP aparece en "Banned IP list"; luego: sudo fail2ban-client set agente unbanip <IP>
```

- Publicación lenta: pon `AGENT_PUBLISH_CMD=sleep 120` en `agente.env`, reinicia, pide un cambio y apruébalo desde el
  enlace: debe dar 200 (no 504) a los ~2 min. Deja después el comando real y reinicia.
- `/preview/`: `curl -s -D - -o /dev/null $U/preview/<previewId>/index.html` (GET, no `-I`; el `previewId` sale de
  `GET /api/change/<id>`, no es el de `/review/`) de un cambio pendiente trae
  `content-security-policy: sandbox allow-scripts allow-forms allow-popups` (nginx no la pisa).
- Un cambio real de punta a punta: pedido → enlace de revisión → aprobar → el sitio del hosting cambia.
- Pide un cambio sobre la página más grande y mide `result.seconds` (o `last24h.avgSeconds` en /api/health). Si una
  llamada pasa de ~4 min, conviene GPU (ver abajo).

Cómo sé que quedó bien: todas las respuestas son las anotadas, y el cambio real quedó publicado con `published: true`.

## 15) Reinicio

```sh
sudo reboot
# al volver:
systemctl is-active ollama nginx fail2ban
sudo systemctl --user -M agente@ is-active agente@CLIENTE
```

Cómo sé que quedó bien: todo da `active` sin entrar como `agente`, y /api/health da 200 desde el monitor.

## Deshacer un cambio aprobado

No hay endpoint para deshacer. Solo el operador, a mano, como usuario `agente` y sin un cambio en curso.

```sh
S=~/clientes/CLIENTE/sitio
# El id es el del enlace /review/<id>. zgrep también lee los meses ya rotados (.gz).
zgrep -h '"status":"approved"' ~/clientes/CLIENTE/previews/historial.jsonl* | grep '"id":"ID"'   # copiar "commit"
git -C $S status --short        # debe salir vacío
git -C $S show COMMIT           # comprobar que es ese cambio
# Solo si el sitio tiene origin: bajar antes lo de los devs.
git -C $S fetch origin main && git -C $S merge --ff-only origin/main
git -C $S -c user.name=Agente -c user.email=agente@localhost revert --no-edit COMMIT
# Subirlo al hosting (publica el main actual).
T=$(sed -n 's/^AGENT_TOKEN=//p' ~/clientes/CLIENTE/agente.env)
curl -s -X POST -H "Authorization: Bearer $T" http://127.0.0.1:PUERTO/api/publish
```

- Los `-c user.*` son necesarios: sin identidad git el revert falla, deja el sitio con cambios sin commit y el agente
  responde 409 a todo.
- Si `merge --ff-only` falla porque divergieron, resuélvelo primero como `site_conflict` (paso 7).
- Con `origin` y sin push habilitado, el revert queda solo en el sitio y en el hosting, como una aprobación: el próximo
  push de un dev dará `site_conflict` (paso 7).
- Si el revert da conflicto (un cambio posterior tocó lo mismo): `git -C $S revert --abort` y pide la corrección como un
  cambio nuevo. Para deshacer varios, del más nuevo al más viejo.
- Nunca `git reset` ni rebase en el sitio: el historial apunta a esos commits.
- Respuestas de /api/publish: 200 publicado; 502 falló el comando de publicación (el motivo viene en `error` y
  `output`); 409 hay un cambio en curso o el sitio tiene cambios sin commit; 400 no hay `AGENT_PUBLISH_CMD` (piloto:
  basta el revert, no hay nada que subir); 401 token malo.
- El portal no se entera: el cambio sigue como aprobado y el ticket como "Aceptado". Avisa al cliente a mano; si quiere
  otra cosa, abre un ticket nuevo.
- Una vista previa pendiente puede pedir al cliente revisarla otra vez, o pedir el cambio de nuevo si toca los mismos
  archivos.

Cómo sé que quedó bien: `git -C $S log --oneline -1` muestra `Revert "Cambio ..."`, `git -C $S status --short` sale
vacío, /api/publish respondió `"published": true` (salvo piloto) y la página del hosting muestra lo anterior.

## Cuándo pasar a GPU

Con más de 3 clientes, cambios de más de ~4 min o errores "Ollama tardó más de…" en el journal o en `change.failed`.
Qué cambia:

- En el override de Ollama: `OLLAMA_NUM_PARALLEL=2` a `4` (en CPU sigue en 1).
- En cada `agente.env`: `OLLAMA_TIMEOUT_MS` más bajo (p. ej. 60000-120000); en CPU es ≈ N_clientes × 300000 porque
  el tiempo en la cola de Ollama se descuenta del límite.
- `OLLAMA_NUM_CTX` (y `OLLAMA_CONTEXT_LENGTH`, igual en todos) solo si la VRAM alcanza.

## Límites conocidos

- Un subdominio por cliente: el agente no funciona bajo una ruta (`/clienteA/`), porque review.html y chat.html usan
  rutas absolutas `/api/...`; `AGENT_PUBLIC_URL` con ruta impide arrancar.
- El id secreto va en la URL de revisión: quien tenga el enlace (o lea el access_log de nginx) puede aprobar. Por eso
  el log va en 640 y rota.
- `rsync --delete` (y `lftp mirror -R --delete`) pisa lo que solo vive en el hosting (`.htaccess`, uploads,
  `.well-known/`): exclúyelo y revisa el simulacro antes de activarlo.
