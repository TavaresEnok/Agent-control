"""Launch a host CLI under Landlock.

Without options: writes only to HOME, TMPDIR and /dev/null; reads and execution are not restricted (Claude, Codex and Grok
readers). Options, before the command:
  --write DIR   also writable (the Gemini programmer's worktree); repeatable
  --read PATH   readable (file or directory); repeatable
  --exec PATH   executable and readable file; repeatable
  --proc-self   readable /proc/<this pid>, which stays the pid of the command after exec
Any --read or --exec also restricts reads and execution to HOME, TMPDIR, the --write folders and the paths given (Gemini).
`--` ends the options.
"""
import ctypes
import os
import platform
import stat
import sys

CREATE, ADD, RESTRICT = 444, 445, 446
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1 << 0, 1 << 1, 1 << 2, 1 << 3
# Rights a rule on a regular file may carry (the others apply to directories only).
FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | (1 << 14)
libc = ctypes.CDLL(None, use_errno=True)


def checked(result):
    if result < 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    return result


class Beneath(ctypes.Structure):
    _pack_ = 1
    _fields_ = [('access', ctypes.c_uint64), ('parent', ctypes.c_int32)]


def options(argv):
    writes, reads, execs, proc = [], [], [], False
    while argv:
        flag = argv[0]
        if flag == '--':
            argv = argv[1:]
            break
        if flag == '--proc-self':
            proc, argv = True, argv[1:]
            continue
        if flag not in ('--write', '--read', '--exec'):
            break
        if len(argv) < 2 or not os.path.isabs(argv[1]):
            raise RuntimeError('invalid ' + flag)
        {'--write': writes, '--read': reads, '--exec': execs}[flag].append(argv[1])
        argv = argv[2:]
    if not argv:
        raise RuntimeError('no command')
    return writes, reads, execs, proc, argv


def main():
    if platform.system() != 'Linux' or platform.machine() not in ('x86_64', 'aarch64'):
        raise RuntimeError('unsupported Landlock host')
    abi = checked(libc.syscall(CREATE, None, 0, 1))
    # WRITE_FILE, REMOVE_*, MAKE_*, plus REFER and TRUNCATE.
    # ABI 3 is needed to prevent truncation of a shared project file.
    if abi < 3:
        raise RuntimeError('Landlock ABI 3 required')
    writes = WRITE_FILE | sum(1 << bit for bit in range(4, 15))
    extra_writes, reads, execs, proc, argv = options(sys.argv[1:])
    confined = bool(reads or execs)
    handled = writes | (EXECUTE | READ_FILE | READ_DIR if confined else 0)
    readable = READ_FILE | READ_DIR
    entries = [(os.environ['HOME'], writes | readable), (os.environ['TMPDIR'], writes | readable),
               ('/dev/null', WRITE_FILE | READ_FILE)]
    entries += [(path, writes | readable) for path in extra_writes]
    entries += [(path, readable) for path in reads]
    entries += [(path, EXECUTE | READ_FILE) for path in execs]
    if proc:
        entries.append(('/proc/' + str(os.getpid()), readable))
    rules = checked(libc.syscall(CREATE, ctypes.byref(ctypes.c_uint64(handled)), 8, 0))
    try:
        for path, access in entries:
            try:
                fd = os.open(os.path.realpath(path), os.O_PATH)
            except FileNotFoundError:
                if path in reads:
                    continue
                raise
            try:
                access &= handled
                if not stat.S_ISDIR(os.fstat(fd).st_mode):
                    access &= FILE_RIGHTS
                rule = Beneath(access, fd)
                checked(libc.syscall(ADD, rules, 1, ctypes.byref(rule), 0))
            finally:
                os.close(fd)
        checked(libc.prctl(38, 1, 0, 0, 0))
        checked(libc.syscall(RESTRICT, rules, 0))
    finally:
        os.close(rules)
    os.execv(argv[0], argv) if confined else os.execvp(argv[0], argv)


if __name__ == '__main__':
    main()
