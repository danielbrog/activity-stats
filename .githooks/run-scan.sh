# Shared by the hooks in this folder, not a hook itself: runs the secret scan with the given
# arguments and exits, with 0 only when the scan ends in CLEAN.
#
# The scanner is the one next to the running hook, but it scans the folder git runs the hook
# in. The two differ when core.hooksPath points at another worktree's hooks.

run_scan() {
    hook=$(basename "$0")
    scanner="$(cd "$(dirname "$0")/.." && pwd)/scripts/scan_secrets.py"
    cd "$(git rev-parse --show-toplevel)" || exit 1

    # Git Bash on Windows has `python` or `py`; Linux and macOS usually have `python3`.
    # `--version` weeds out the Windows Store stub, which exists but isn't a real Python.
    for candidate in python "py -3" python3; do
        if $candidate --version >/dev/null 2>&1 </dev/null; then
            output=$($candidate -I "$scanner" "$@")
            status=$?
            echo "$output"
            if [ "$status" -eq 0 ] && [ "$(echo "$output" | tail -n 1)" = "CLEAN" ]; then
                exit 0
            fi
            echo "$hook: secret scan didn't end in CLEAN, so git was stopped." >&2
            exit 1
        fi
    done

    echo "$hook: no Python found (tried python, py -3, python3), so the secret scan" \
        "couldn't run and git was stopped." >&2
    exit 1
}
