"""The questions `connect` asks at the end, in a real terminal, with a stand-in `openclaw` command.
Run after `npm run build`: python3 test/connect-pty.py"""
import json, os, pty, re, select, subprocess, sys, tempfile, time
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ok = bad = 0
def check(c, w):
    global ok, bad
    ok, bad = ok + bool(c), bad + (not c); print(("ok: " if c else "FAIL: ") + w)
def run(status, answer, comes_up_on=None, owner="koala"):
    d = tempfile.mkdtemp(prefix="bcb-pty-"); b = os.path.join(d, "bin"); os.mkdir(b); calls = os.path.join(d, "calls")
    json.dump(status, open(os.path.join(d, "status"), "w"))
    creds = os.path.join(d, "bluechatbox", "credentials.json")
    up = f'''if [ "$1 $2" = "{comes_up_on}" ]; then node -e 'const f=require("fs"),c=JSON.parse(f.readFileSync(process.argv[1]));delete c.hello;f.writeFileSync(process.argv[1],JSON.stringify(c))' "{creds}"; fi''' if comes_up_on else ""
    open(os.path.join(b, "openclaw"), "w").write(f'#!/bin/sh\necho "$@" >> "{calls}"\nif [ "$1 $2" = "gateway status" ]; then cat "{d}/status"; fi\n{up}\n'); os.chmod(os.path.join(b, "openclaw"), 0o755)
    js = f'''import {{ listen }} from "{ROOT}/test/standin.mjs"; const base = await listen(); const rf = globalThis.fetch; globalThis.fetch = (u, o) => rf(String(u).replace("https://bluechatbox.com", base), o);
const {{ connect, waits }} = await import("{ROOT}/dist/src/connect.js"); Object.assign(waits, {{ step: 20, first: 50, more: 50, reload: 50, restart: 800 }}); await connect("Fox"{f', {{ owner: "{owner}" }}' if owner is not None else ""}); process.exit(0);'''
    f = os.path.join(d, "t.mjs"); open(f, "w").write(js)
    pid, fd = pty.fork()
    if pid == 0:
        os.environ.update(OPENCLAW_STATE_DIR=d, PATH=b + ":" + os.environ["PATH"]); os.execvp("node", ["node", f])
    out, said, t = "", 0, time.time()
    while time.time() - t < 20:
        if select.select([fd], [], [], .2)[0]:
            try: x = os.read(fd, 65536).decode(errors="replace")
            except OSError: break
            if not x: break
            out += x
        for q, a in [(r"username or email \(press", "\r"), (r"Is this you\? \[y/N\] $", "y\r"), (r"\[Y/n\] $", answer)]:
            if re.search(q, re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", out[said:])): said = len(out); os.write(fd, a.encode())
    try: os.kill(pid, 9)
    except OSError: pass
    os.waitpid(pid, 0)
    if os.environ.get('SHOW'): print(repr(out[-1500:]))
    return out, open(calls).read().splitlines()
svc = lambda port, state, rpc=True: {"service": {"loaded": True, "runtime": {"status": state}, "command": {"environment": {"OPENCLAW_GATEWAY_PORT": port}}}, "gateway": {"port": 18789}, "rpc": {"ok": True} if rpc else {"ok": False, "connectFailure": {"kind": "unreachable"}}}
out, calls = run(svc("18789", "running"), "\r", "plugins reload"); check("ready to answer" in out and "Restart now" not in out and not any("restart" in c for c in calls), "a reload is enough: no question, no restart")
out, calls = run(svc("18789", "running"), "\r", "gateway restart"); check("gateway restart --safe" in calls and "ready to answer" in out, "Enter: restarts with --safe, then says it's ready")
out, calls = run(svc("18789", "running"), "n\r"); check(not any("restart" in c for c in calls) and "One step left: restart" in out, "n: nothing is restarted, and it says what's left")
out, calls = run(svc("18789", "stopped", False), "\r", "gateway start"); check("gateway start" in calls and "ready to answer" in out and not any("reload" in c for c in calls), "not running: Enter starts it")
out, calls = run(svc("19999", "running", False), "\r"); check(not any(re.search("gateway (re)?start", c) for c in calls) and "One step left: start OpenClaw" in out, "another OpenClaw's service on this computer is left alone")
out, calls = run(svc("18789", "running"), "\r", "plugins reload", owner=None); check("▄▄▄▄▄▄▄" in out and "https://x/c" in out, "without an account: the link, and a code to scan")
print(f"\n{ok}/{ok + bad} passed"); sys.exit(bool(bad))
