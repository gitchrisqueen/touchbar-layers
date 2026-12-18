#!/usr/bin/python3 -I
# Проверка лимитов Claude раз в 10 минут (LaunchAgent com.touchbarlayers.claude-probe).
# Запускает Claude Code в псевдотерминале с крошечным вопросом самой лёгкой моделью.
# После ответа Claude Code сам вызывает строку состояния (scripts/claude-statusline.mjs),
# она пишет остаток лимитов в кэш. Токены здесь не читаются и не пишутся: вход хранит сам Claude Code.
import os, pty, select, signal, time, re, sys

HOME = os.path.expanduser('~')
CLI = os.path.join(HOME, '.local/bin/claude')
OUT = os.path.join(HOME, 'Library/Caches/touchbar-layers/claude-statusline.json')
# Отдельная пустая папка. Доверие к ней пользователь подтверждает сам один раз (см. README);
# сами на вопрос «доверяете папке?» не отвечаем.
WORK = os.environ.get('TBL_PROBE_DIR', os.path.join(HOME, 'Library/Application Support/touchbar-layers/probe'))
os.makedirs(WORK, exist_ok=True)
DEBUG = '--debug' in sys.argv

def mtime():
    try: return os.stat(OUT).st_mtime
    except OSError: return 0

before = mtime()
pid, fd = pty.fork()
if pid == 0:
    os.chdir(WORK)
    # Чистое окружение, как у обычного Терминала.
    env = {'HOME': HOME, 'USER': os.environ.get('USER', ''), 'LOGNAME': os.environ.get('USER', ''),
           'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'TERM': 'xterm-256color', 'LANG': 'en_US.UTF-8',
           'SHELL': '/bin/bash', 'COLUMNS': '120', 'LINES': '40'}
    # CLI is a shell shim (needs bash) or a real binary (exec directly).
    prog = ['/bin/bash', CLI] if open(CLI, 'rb').read(2) == b'#!' else [CLI]
    os.execve(prog[0], prog + ['--model', 'haiku', 'Ответь одной буквой: о'], env)

buf = b''; start = time.time(); last_key = 0; result = 'no_data'
while time.time() - start < 120:
    if mtime() > before:
        result = 'ok'; break
    r, _, _ = select.select([fd], [], [], 1)
    if not r: continue
    try: chunk = os.read(fd, 65536)
    except OSError: break
    buf = (buf + chunk)[-20000:]
    flat = re.sub(rb'\x1b\[[0-9;?]*[a-zA-Z]', b'', buf[-4000:]).replace(b' ', b'').lower()
    if b'/login' in flat or b'selectloginmethod' in flat:
        result = 'not_logged_in'; break  # сами не входим
    if b'itrustthisfolder' in flat or b'isn\'ttrusted' in flat:
        result = 'folder_not_trusted'; break  # доверие решает пользователь
    if time.time() - last_key > 3:
        if b'textstyle' in flat:  # экран оформления: вариант по умолчанию
            time.sleep(1.5); os.write(fd, b'\r'); last_key = time.time(); buf = b''
        elif b'esctocancel' in flat or b'esctokeep' in flat:  # прочие предложения: отказываемся
            time.sleep(1.5); os.write(fd, b'\x1b'); last_key = time.time(); buf = b''

if DEBUG:
    print(re.sub(rb'\x1b\[[0-9;?]*[a-zA-Z]', b'', buf).decode('utf8', 'replace')[-1500:])
for sig in (signal.SIGTERM, signal.SIGKILL):
    try: os.kill(pid, sig); time.sleep(1)
    except OSError: break
try: os.waitpid(pid, os.WNOHANG)
except OSError: pass
print(time.strftime('%Y-%m-%dT%H:%M:%S'), result, round(time.time() - start), 's')
sys.exit(0 if result == 'ok' else 1)
