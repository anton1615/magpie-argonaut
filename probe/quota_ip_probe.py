#!/usr/bin/env python3
"""Probe whether Argo anonymous quota is bound to the device id or the exit IP.

Run on a host with direct egress and an optional HTTP proxy:
  python3 probe/quota_ip_probe.py sample --device-file /tmp/argo-device --chars 380000
  python3 probe/quota_ip_probe.py burn --device-file /tmp/argo-device --proxy http://proxy.example:8080

The burn mode exhausts the smallest anonymous bucket (gpt-6-astra, 5M tokens)
with large prompt-only requests, then sends the same device id directly and
through the proxy. It never prints the device id in full.
"""
import argparse
import hashlib
import hmac
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.request

SITE = "https://argoai.top"
VERSION = "0.3.1"
SIGNING_KEY = "65dbe80da36a679e3b485dcad58885ac0974a25ea6409054"
ANON_TOKEN = "argonaut-anon"
DEFAULT_MODEL = "gpt-6-astra"
BUCKET = {
    "qwen4-35b-a3b-abliterated": "anon-qwen",
    "gpt-6-astra": "anon-astra",
    "aethos-symbiosis-v2": "anon-aethos",
    "aethos-palamedes": "anon-aethos",
    "aethos-cerberus": "anon-aethos",
}
NOOP_TOOL = {
    "type": "function",
    "function": {
        "name": "argo_noop",
        "description": "Do not call this tool; present only because the endpoint requires a non-empty tools array.",
        "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
    },
}


def make_opener(proxy=None):
    if proxy:
        handler = urllib.request.ProxyHandler({"http": proxy, "https": proxy})
    else:
        # Ignore environment proxies for the direct control path.
        handler = urllib.request.ProxyHandler({})
    return urllib.request.build_opener(handler)


def request(opener, method, url, headers=None, body=None, timeout=120):
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with opener.open(req, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers), error.read()
    except Exception as error:  # network failure
        return 0, {}, f"{type(error).__name__}: {error}".encode()


def parse_error(text):
    try:
        data = json.loads(text)
    except Exception:
        return text[:400]
    error = data.get("error")
    if isinstance(error, str):
        return error
    if isinstance(error, dict) and isinstance(error.get("message"), str):
        return error["message"]
    if isinstance(data.get("message"), str):
        return data["message"]
    return text[:400]


def me(opener, device):
    headers = {
        "accept": "application/json",
        "x-argonaut-device": device,
        "x-argonaut-version": VERSION,
        "user-agent": "argo-quota-probe/1",
    }
    status, _, body = request(opener, "GET", f"{SITE}/cli/me", headers=headers, timeout=30)
    try:
        data = json.loads(body)
    except Exception:
        data = {"raw": body.decode("utf-8", "replace")[:300]}
    return status, data


def meters_of(data):
    limits = data.get("limits") if isinstance(data, dict) else None
    if isinstance(limits, dict) and isinstance(limits.get("limits"), list):
        return limits["limits"]
    if isinstance(limits, list):
        return limits
    return []


def meter_of(data, model):
    wanted = BUCKET.get(model)
    for meter in meters_of(data):
        if meter.get("id") == wanted:
            return meter
    return None


def signature(ts, device, session, raw_body):
    body_hash = hashlib.sha256(raw_body.encode()).hexdigest()
    payload = f"{ts}\n{device}\n{session}\n{body_hash}".encode()
    return hmac.new(SIGNING_KEY.encode(), payload, hashlib.sha256).hexdigest()


def chat(opener, device, model, prompt, max_tokens=8, timeout=180):
    session = os.environ.get("ARGO_PROBE_SESSION") or f"ses_{hashlib.sha256(device.encode()).hexdigest()[:32]}"
    os.environ["ARGO_PROBE_SESSION"] = session
    raw_body = json.dumps(
        {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "tools": [NOOP_TOOL],
            "tool_choice": "none",
            "max_tokens": max_tokens,
            "stream": False,
        },
        separators=(",", ":"),
    )
    ts = int(time.time())
    headers = {
        "content-type": "application/json",
        "accept": "application/json",
        "authorization": f"Bearer {ANON_TOKEN}",
        "x-argonaut-device": device,
        "x-argonaut-version": VERSION,
        "x-argonaut-session": session,
        "x-argonaut-ts": str(ts),
        "x-argonaut-sig": signature(ts, device, session, raw_body),
        "user-agent": "argo-quota-probe/1",
    }
    status, response_headers, body = request(
        opener,
        "POST",
        f"{SITE}/v1/chat/completions",
        headers=headers,
        body=raw_body.encode(),
        timeout=timeout,
    )
    text = body.decode("utf-8", "replace")
    return status, response_headers, text


def read_device(path):
    if path and os.path.exists(path):
        device = open(path).read().strip()
    else:
        device = secrets.token_hex(16)
    if len(device) != 32 or any(c not in "0123456789abcdef" for c in device):
        raise SystemExit(f"invalid device id in {path}")
    if path:
        with open(path, "w") as file:
            file.write(device + "\n")
        try:
            os.chmod(path, 0o600)
        except Exception:
            pass
    return device


def short_device(device):
    return f"{device[:8]}…"


def make_prompt(chars):
    unit = "The quick brown fox jumps over the lazy dog while the argonaut probes the daily token quota boundary with steady measured words. "
    return (unit * ((chars // len(unit)) + 1))[:chars]


def print_meters(label, status, data):
    meters = meters_of(data)
    summary = [
        {
            "id": meter.get("id"),
            "used": meter.get("used"),
            "limit": meter.get("limit"),
            "requestsUsed": meter.get("requestsUsed"),
            "requestsLimit": meter.get("requestsLimit"),
        }
        for meter in meters
    ]
    print(json.dumps({"label": label, "status": status, "plan": data.get("plan") if isinstance(data, dict) else None, "meters": summary}))


def cmd_me(args):
    device = read_device(args.device_file)
    opener = make_opener(None)
    status, data = me(opener, device)
    print_meters("direct", status, data)
    if args.proxy:
        proxy_opener = make_opener(args.proxy)
        ip_status, _, ip_body = request(proxy_opener, "GET", "https://api.ipify.org", timeout=45)
        print(json.dumps({"proxy_exit_ip": ip_body.decode("utf-8", "replace") if ip_status == 200 else None, "ip_status": ip_status}))
        status, data = me(proxy_opener, device)
        print_meters("proxy", status, data)


def cmd_sample(args):
    device = read_device(args.device_file)
    opener = make_opener(None)
    model = args.model
    status0, before = me(opener, device)
    meter0 = meter_of(before, model)
    print_meters("before", status0, before)
    prompt = make_prompt(args.chars)
    started = time.time()
    status, headers, text = chat(opener, device, model, prompt, max_tokens=args.max_tokens, timeout=args.timeout)
    elapsed = round(time.time() - started, 2)
    status1, after = me(opener, device)
    meter1 = meter_of(after, model)
    delta = None
    if meter0 and meter1:
        delta = {"used": (meter1.get("used") or 0) - (meter0.get("used") or 0), "requestsUsed": (meter1.get("requestsUsed") or 0) - (meter0.get("requestsUsed") or 0)}
    print(json.dumps({"sample": {"prompt_chars": len(prompt), "status": status, "elapsed_s": elapsed, "delta": delta, "error": None if status == 200 else parse_error(text), "body_prefix": text[:200] if status == 200 else None}}))
    print_meters("after", status1, after)


def cmd_burn(args):
    import re
    def is_rate_limit(error):
        return status == 429 and bool(re.search(r"wait a minute|too many requests", error or "", re.I))
    device = read_device(args.device_file)
    opener = make_opener(None)
    model = args.model
    proxy = args.proxy
    prompt = make_prompt(args.chars)
    print(json.dumps({"start": {"device": short_device(device), "model": model, "chars": len(prompt), "direct_exit": True}}))
    status, data = me(opener, device)
    print_meters("initial", status, data)

    quota_hit = False
    for attempt in range(1, args.max_requests + 1):
        if args.pace > 0:
            time.sleep(args.pace)
        status, _, text = chat(opener, device, model, prompt, max_tokens=args.max_tokens, timeout=args.timeout)
        error = None if status == 200 else parse_error(text)
        for rate_try in range(1, 6):
            if not is_rate_limit(error):
                break
            print(json.dumps({"attempt": attempt, "status": status, "rate_retry": rate_try, "error": error}), flush=True)
            time.sleep(60)
            status, _, text = chat(opener, device, model, prompt, max_tokens=args.max_tokens, timeout=args.timeout)
            error = None if status == 200 else parse_error(text)
        if status == 429 and "Another Argonaut run is already going on this device" in (error or ""):
            print(json.dumps({"attempt": attempt, "status": status, "lock_retry": 2}), flush=True)
            time.sleep(2)
            status, _, text = chat(opener, device, model, prompt, max_tokens=args.max_tokens, timeout=args.timeout)
            error = None if status == 200 else parse_error(text)
        for busy_try in range(1, 13):
            if status != 503:
                break
            if busy_try == 1 or busy_try % 4 == 0:
                print(json.dumps({"attempt": attempt, "status": status, "error": error, "busy_retry": busy_try}), flush=True)
            time.sleep(10 if busy_try <= 2 else 20)
            status, _, text = chat(opener, device, model, prompt, max_tokens=args.max_tokens, timeout=args.timeout)
            error = None if status == 200 else parse_error(text)
        if status == 200:
            if attempt == 1 or attempt % 5 == 0:
                print(json.dumps({"attempt": attempt, "status": status}), flush=True)
            continue
        status_me, data = me(opener, device)
        print(json.dumps({"attempt": attempt, "status": status, "error": error, "used": (meter_of(data, model) or {}).get("used"), "limit": (meter_of(data, model) or {}).get("limit")}), flush=True)
        used_now = (meter_of(data, model) or {}).get("used") or 0
        limit_now = (meter_of(data, model) or {}).get("limit") or 0
        if status == 429 and (used_now >= limit_now or re.search(r"daily|quota|exhaust|used all|no .*left", error or "", re.I)):
            quota_hit = True
            break
        if is_rate_limit(error):
            time.sleep(60)
            continue
        print(json.dumps({"stop": "non_200_error", "status": status, "error": error}))
        break
    status_me, data = me(opener, device)
    print_meters("post_loop", status_me, data)
    print_meters("final_direct", status, data)

    # Direct request after quota exhaustion (small prompt to distinguish quota from size/lock).
    status_direct, _, text_direct = chat(opener, device, model, "Reply with exactly OK.", max_tokens=8, timeout=60)
    direct_err = None if status_direct == 200 else parse_error(text_direct)
    print(json.dumps({"after_direct_small": {"status": status_direct, "error": direct_err, "body_prefix": text_direct[:200] if status_direct == 200 else None}}))

    if not proxy:
        print(json.dumps({"note": "no --proxy given; skipping proxy comparison"}))
        return

    proxy_opener = make_opener(proxy)
    ip_status, _, ip_body = request(proxy_opener, "GET", "https://api.ipify.org", timeout=45)
    exit_ip = ip_body.decode("utf-8", "replace") if ip_status == 200 else None
    print(json.dumps({"proxy": proxy, "exit_ip": exit_ip, "ip_status": ip_status}))
    status_proxy_me, data_proxy_me = me(proxy_opener, device)
    print_meters("proxy_me", status_proxy_me, data_proxy_me)
    status_proxy, _, text_proxy = chat(proxy_opener, device, model, "Reply with exactly OK.", max_tokens=8, timeout=60)
    proxy_err = None if status_proxy == 200 else parse_error(text_proxy)
    print(json.dumps({"after_proxy_small": {"status": status_proxy, "error": proxy_err, "body_prefix": text_proxy[:200] if status_proxy == 200 else None}}))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p_me = sub.add_parser("me")
    p_me.add_argument("--device-file", required=True)
    p_me.add_argument("--proxy")
    p_me.set_defaults(func=cmd_me)

    p_sample = sub.add_parser("sample")
    p_sample.add_argument("--device-file", required=True)
    p_sample.add_argument("--model", default=DEFAULT_MODEL)
    p_sample.add_argument("--chars", type=int, default=380000)
    p_sample.add_argument("--max-tokens", type=int, default=8)
    p_sample.add_argument("--timeout", type=int, default=180)
    p_sample.set_defaults(func=cmd_sample)

    p_burn = sub.add_parser("burn")
    p_burn.add_argument("--device-file", required=True)
    p_burn.add_argument("--model", default=DEFAULT_MODEL)
    p_burn.add_argument("--chars", type=int, default=380000)
    p_burn.add_argument("--max-tokens", type=int, default=8)
    p_burn.add_argument("--timeout", type=int, default=180)
    p_burn.add_argument("--max-requests", type=int, default=200)
    p_burn.add_argument("--pace", type=float, default=2.0)
    p_burn.add_argument("--proxy")
    p_burn.set_defaults(func=cmd_burn)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
