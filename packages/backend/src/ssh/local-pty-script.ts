export const PTY_BRIDGE_SCRIPT = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios

cols, rows = int(sys.argv[1]), int(sys.argv[2])
cmd = sys.argv[3:]

def set_winsize(fd, r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))

def write_all(fd, data):
    view = memoryview(data)
    while len(view) > 0:
        n = os.write(fd, view)
        view = view[n:]

master_fd, slave_fd = pty.openpty()
set_winsize(slave_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    os.setsid()
    fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.close(3)
    except OSError:
        pass
    os.execvp(cmd[0], cmd)

os.close(slave_fd)
stdin_fd = sys.stdin.fileno()
ctrl_fd = 3
ctrl_buf = b""
stdin_open = True
ctrl_open = True

def signal_child(sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass

def on_term(_signum, _frame):
    signal_child(signal.SIGHUP)

signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGHUP, on_term)

def exit_from_status(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1

while True:
    watch = [master_fd]
    if stdin_open:
        watch.append(stdin_fd)
    if ctrl_open:
        watch.append(ctrl_fd)
    try:
        rlist, _, _ = select.select(watch, [], [], 0.2)
    except InterruptedError:
        continue

    if ctrl_fd in rlist:
        try:
            chunk = os.read(ctrl_fd, 1024)
        except OSError:
            chunk = b""
        if not chunk:
            ctrl_open = False
        else:
            ctrl_buf += chunk
            while b"\\n" in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b"\\n", 1)
                parts = line.decode("ascii", "ignore").strip().split()
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    set_winsize(master_fd, int(parts[0]), int(parts[1]))
                    signal_child(signal.SIGWINCH)

    if stdin_fd in rlist:
        try:
            chunk = os.read(stdin_fd, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            stdin_open = False
        else:
            try:
                write_all(master_fd, chunk)
            except OSError:
                break

    if master_fd in rlist:
        try:
            data = os.read(master_fd, 4096)
        except OSError as e:
            if e.errno == errno.EIO:
                break
            raise
        if not data:
            break
        write_all(1, data)

    done_pid, status = os.waitpid(pid, os.WNOHANG)
    if done_pid == pid:
        while True:
            r2, _, _ = select.select([master_fd], [], [], 0.02)
            if master_fd not in r2:
                break
            try:
                d = os.read(master_fd, 4096)
            except OSError:
                break
            if not d:
                break
            write_all(1, d)
        os.close(master_fd)
        sys.exit(exit_from_status(status))

os.close(master_fd)
_, status = os.waitpid(pid, 0)
sys.exit(exit_from_status(status))
`;
