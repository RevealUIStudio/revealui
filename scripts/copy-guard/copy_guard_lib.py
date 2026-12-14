#!/usr/bin/env python3
"""Shared helpers for copy_guard.py. Standard library only. Never prints a matched name."""
import fnmatch
import os
import subprocess
import sys

EM_DASH = "\u2014"
EN_DASH = "\u2013"
DASH_KINDS = {EM_DASH: "em", EN_DASH: "en"}

BINARY_EXT = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tgz",
    ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp4", ".mp3", ".snap", ".har", ".avif",
}


def is_text_bytes(data):
    return b"\x00" not in data[:8000]


def decode(data):
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


class GitSource:
    """Reads file content and paths either from the worktree or from a commit."""

    def __init__(self, repo, rev=None):
        self.repo = repo
        self.rev = rev

    def _git(self, *args, binary=False):
        res = subprocess.run(["git", "-C", self.repo, *args], capture_output=True)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.decode("utf-8", "replace").strip())
        return res.stdout if binary else res.stdout.decode("utf-8", "replace")

    def list_files(self, only=None):
        if only:
            return list(only)
        if self.rev:
            out = self._git("ls-tree", "-r", "--name-only", "-z", self.rev)
        else:
            out = self._git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
        return [p for p in out.split("\0") if p]

    def read(self, path):
        if self.rev:
            return self._git("show", f"{self.rev}:{path}", binary=True)
        full = os.path.join(self.repo, path)
        try:
            with open(full, "rb") as fh:
                return fh.read()
        except (IsADirectoryError, FileNotFoundError):
            return None

    def log_messages(self, base=None, head=None, rev=None):
        """Returns list of (sha, text) for commit messages in base..head, else HEAD only."""
        if base and head:
            rng = [f"{base}..{head}"]
        elif rev:
            rng = ["-n", "1", rev]
        else:
            rng = ["-n", "1", "HEAD"]
        out = self._git("log", "--format=%H%x00%B%x00%x01", *rng)
        rows = []
        for chunk in out.split("\x00\x01"):
            if not chunk.strip("\n"):
                continue
            sha, _, body = chunk.lstrip("\n").partition("\x00")
            rows.append((sha.strip(), body))
        return rows


def glob_match(path, pattern):
    """fnmatch with ** support and directory-prefix support (a pattern ending in / matches the directory)."""
    if pattern.startswith("/"):
        return path == pattern[1:] or path.startswith(pattern[1:])
    if pattern.endswith("/"):
        return path.startswith(pattern) or ("/" + pattern) in ("/" + path)
    if "**" in pattern:
        # translate ** to match across slashes
        parts = pattern.split("**")
        pat = "*".join(p.strip("/") if i not in (0, len(parts) - 1) else p for i, p in enumerate(parts))
        pat = pat.replace("**", "*")
        if fnmatch.fnmatch(path, pat):
            return True
        # also allow matching a basename-only pattern
    if fnmatch.fnmatch(path, pattern):
        return True
    if "/" not in pattern:
        return fnmatch.fnmatch(os.path.basename(path), pattern)
    return False


def any_glob(path, patterns):
    """Patterns: '**!' prefix negates. A positive match with no later negation match counts."""
    pos = [p for p in patterns if not p.startswith("**!")]
    neg = [p[3:] for p in patterns if p.startswith("**!")]
    return any(glob_match(path, p) for p in pos) and not any(glob_match(path, p) for p in neg)


def load_lines(path):
    out = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.rstrip("\r\n")
            s = line.strip()
            if not s or s.startswith("#"):
                continue
            out.append(line)
    return out


def parse_pattern_text(text, origin, default_class):
    """Parse 'tag|literal|reason' lines. Lines may carry a class prefix on the tag: vendor-*, client-*, person-*, prospect-*.
    Returns list of dicts {tag, literal, klass, index}. index counts pattern lines only (blank lines and # comments are not
    counted), starting at 1, like the client leak scanner. Raises ValueError on malformed input."""
    out = []
    for n, line in enumerate(text.splitlines(), 1):
        s = line.strip("\r").strip()
        if not s or s.startswith("#"):
            continue
        parts = s.split("|")
        if len(parts) < 3 or not parts[0].strip() or not parts[1]:
            raise ValueError(f"{origin} line {n} is not tag|literal|reason")
        tag = parts[0].strip()
        literal = parts[1]
        klass = default_class
        for pref in ("vendor", "competitor", "client", "prospect", "person", "contact"):
            if tag.lower().startswith(pref + "-") or tag.lower() == pref:
                klass = "vendor" if pref in ("vendor", "competitor") else "client"
                break
        out.append({"tag": tag, "literal": literal, "klass": klass, "index": len(out) + 1})
    return out


def load_secret_patterns(env_name, file_fallback, default_class, required, in_ci):
    """Load patterns from env env_name, else from a gitignored local file. Returns (patterns, status).
    status is 'ok', 'missing' or 'malformed'."""
    text = os.environ.get(env_name, "")
    origin = env_name
    if not text.strip() and not in_ci and file_fallback and os.path.isfile(file_fallback):
        with open(file_fallback, encoding="utf-8") as fh:
            text = fh.read()
        origin = os.path.basename(file_fallback)
    if not text.strip():
        return [], ("missing" if required else "optional-missing")
    try:
        pats = parse_pattern_text(text, origin, default_class)
    except ValueError as exc:
        sys.stderr.write(f"[copy-guard] error: {exc}\n")
        return [], "malformed"
    if not pats:
        return [], ("missing" if required else "optional-missing")
    return pats, "ok"
