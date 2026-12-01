"""
Keeps the free Supabase project awake. Supabase pauses a Free plan project that shows too
little database activity over seven days; this reads one row from public.keepalive on
every daily refresh. No secrets: it uses the public URL and key already in docs/config.js,
and does nothing at all until those are filled in. Never fails the run.

Usage:
  python scraper/keepalive.py
"""
import re
import sys
from pathlib import Path

import requests

CONFIG_JS = Path(__file__).resolve().parent.parent / "docs" / "config.js"


def read_config(text: str) -> tuple[str, str]:
    def get(key):
        m = re.search(rf'{key}\s*:\s*"([^"]*)"', text)
        return m.group(1).strip() if m else ""
    return get("supabaseUrl").rstrip("/"), get("supabaseKey")


def main():
    url, key = read_config(CONFIG_JS.read_text())
    if not url or not key:
        print("Supabase is not configured in docs/config.js: nothing to keep awake.")
        return
    try:
        r = requests.get(f"{url}/rest/v1/keepalive?select=id&limit=1", headers={"apikey": key, "Authorization": f"Bearer {key}"}, timeout=20)
        print(f"Supabase keepalive: HTTP {r.status_code}")
        if r.status_code >= 400:
            print(f"::warning::Supabase keepalive got HTTP {r.status_code}: {r.text[:200]}")
    except Exception as ex:      # a sign-in outage must never fail the listings refresh
        print(f"::warning::Supabase keepalive failed: {ex}", file=sys.stderr)


if __name__ == "__main__":
    main()
