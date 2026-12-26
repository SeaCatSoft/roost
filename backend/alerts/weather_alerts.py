"""
Roost — extreme weather warning emails.

Run each morning by .github/workflows/weather-alerts.yml. For every farm that
has the warning switched on and a location set, it:

  1. fetches the next 24 hours of forecast from MET Norway (air temperature,
     humidity, cloud);
  2. works out the likely temperature inside a coop with no cooling, and how
     hot that feels to the birds, hour by hour (coop_climate.py);
  3. sets that against the ideal for the age of the flock in each pen;
  4. saves the day's outlook (weather_outlooks) for the app to show;
  5. emails the owners, once a day at most, if any pen looks too hot or too
     cold.

Standard library only.

Environment:
  SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY   as the other jobs
  GMAIL_USER, GMAIL_APP_PASSWORD             as the other jobs
  WEATHER_USER_AGENT   how this app identifies itself to MET Norway, which
                       requires an app name AND contact details (an email or
                       website) in every request, and blocks requests without
                       them. Set by the farm owner as a repository secret,
                       e.g. "Roost-farm/1.0 you@example.com".
  APP_URL              optional, for the link in the email

  --dry-run   print what would be sent, send nothing, save nothing.

Forecast data: MET Norway (api.met.no), licensed CC BY 4.0 — credited in
every email and on the screen.
"""

import json
import os
import sys
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from email.message import EmailMessage

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None

from coop_climate import LEVELS, assess_pen, worse
from mailer import DEFAULT_APP_URL, Db, allowed_farms, gmail, mark_high_priority

MET_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact?lat={lat}&lon={lon}"


# ---------- The forecast ----------------------------------------------------------
def fetch_forecast(lat, lon, user_agent):
    """Hourly rows from MET Norway's compact forecast. Coordinates at four
    decimals, as MET asks (finer only defeats their cache)."""
    url = MET_URL.format(lat=f"{float(lat):.4f}", lon=f"{float(lon):.4f}")
    req = urllib.request.Request(url, headers={"User-Agent": user_agent, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.loads(r.read())
    except urllib.error.HTTPError as err:
        hint = (" MET Norway refuses requests whose User-Agent has no contact details: "
                "check the WEATHER_USER_AGENT secret." if err.code == 403 else "")
        raise RuntimeError(f"MET Norway answered {err.code}.{hint}") from None
    rows = []
    for ts in body.get("properties", {}).get("timeseries", []):
        d = ts.get("data", {}).get("instant", {}).get("details", {})
        if "air_temperature" not in d:
            continue
        rows.append({
            "utc": datetime.fromisoformat(ts["time"].replace("Z", "+00:00")),
            "out": float(d["air_temperature"]),
            "rh": float(d.get("relative_humidity", 70.0)),
            "cloud": float(d["cloud_area_fraction"]) if "cloud_area_fraction" in d else None,
        })
    return rows


def next_24h(rows, tz, now_utc):
    """The hours from now to the same time tomorrow, in the farm's time."""
    start = now_utc.replace(minute=0, second=0, microsecond=0)
    end = start + timedelta(hours=24)
    out = []
    for r in rows:
        if start <= r["utc"] < end:
            out.append({**r, "local": r["utc"].astimezone(tz)})
    return out


def farm_tz(name):
    if name and ZoneInfo:
        try:
            return ZoneInfo(name)
        except Exception:
            pass
    return timezone.utc


# ---------- Writing it up -------------------------------------------------------------
LEVEL_WORD = {"warning": "warning", "danger": "DANGER"}

HEAT_ADVICE = ("Open every side curtain and opening fully, early. Keep every drinker running "
               "with cool, fresh water. Feed early in the morning and in the evening, not in "
               "the heat of the day. Don't move, catch or handle birds then. Walk the house "
               "through the afternoon, gently, to keep birds up and drinking.")
COLD_ADVICE = ("Have the brooders or LPG heaters ready and lit before it drops. Close curtains "
               "on the windward side, keep chicks out of draughts, and check how they spread: "
               "huddling under the heat means they are cold.")


def pen_lines(p):
    head = (f"{p['pen']} — {p['cycle']}, day {p['day']} (ideal {p['ideal']:.0f}°C"
            + (f" at {p['rh']}% humidity)" if p.get('rh') is not None else ")"))
    lines = []
    if "hot" in p["kinds"]:
        lines.append(f"  HEAT {LEVEL_WORD[p['level_hot']]} {', '.join(p['hot_windows'])}: "
                     f"the coop may reach {p['max_coop']:.0f}°C and feel like {p['max_feels']:.0f}°C "
                     f"to the birds around {p['max_at']}.")
    if "cold" in p["kinds"]:
        lines.append(f"  COLD {LEVEL_WORD[p['level_cold']]} {', '.join(p['cold_windows'])}: "
                     f"the coop may fall to {p['min_coop']:.0f}°C around {p['min_at']}.")
    if not lines:
        lines.append(f"  No warning — the coop should run {p['min_coop']:.0f}-{p['max_coop']:.0f}°C.")
    return [head] + lines


def subject_for(farm, pens):
    """Names the worst problem of the day: its pen, heat or cold, and the figure."""
    rank = LEVELS.index
    problems = []
    for p in pens:
        if p["level_hot"] in ("warning", "danger"):
            problems.append((rank(p["level_hot"]), 1, p, "hot"))
        if p["level_cold"] in ("warning", "danger"):
            problems.append((rank(p["level_cold"]), 0, p, "cold"))
    level, _, p, kind = max(problems, key=lambda x: (x[0], x[1], x[2]["max_feels"] if x[3] == "hot" else -x[2]["min_coop"]))
    kinds = {k for _, _, _, k in problems}
    word = "heat" if kinds == {"hot"} else "cold" if kinds == {"cold"} else "temperature"
    figure = (f"coop may feel like {p['max_feels']:.0f}°C" if kind == "hot"
              else f"coop may fall to {p['min_coop']:.0f}°C")
    return f"{farm['name']}: {word} {'DANGER' if LEVELS[level] == 'danger' else 'warning'} today — {p['pen']} {figure}"


def body_for(farm, pens, hours, app_url):
    when = hours[0]["local"].strftime("%a %d %b") if hours else ""
    lo = min(h["out"] for h in hours) if hours else 0
    hi = max(h["out"] for h in hours) if hours else 0
    parts = [
        f"Weather for {farm['name']}{' (' + farm['weather_place'] + ')' if farm.get('weather_place') else ''}, "
        f"the 24 hours from {when}: {lo:.0f}-{hi:.0f}°C outside.",
        "",
    ]
    for p in pens:
        parts += pen_lines(p) + [""]
    kinds = {k for p in pens if p["level"] in ("warning", "danger") for k in p["kinds"]}
    if "hot" in kinds:
        parts += ["What helps in the heat: " + HEAT_ADVICE, ""]
    if "cold" in kinds:
        parts += ["What helps in the cold: " + COLD_ADVICE, ""]
    parts += [
        "How this is worked out: the coop is taken as the outside air plus 1-1.5°C for the "
        "building, up to 2.5°C from the sun through the roof around midday, and up to 1.5°C "
        "from the birds as they grow — a coop with no fans or cooling. Heat is judged on how "
        "hot it feels to the birds (temperature and humidity together); the ideal is Ross's, "
        "by age and humidity. If your coop runs hotter or cooler "
        "than this, set the correction on the Weather screen.",
        "",
        f"Weather screen: {app_url.rstrip('/')}/weather.html",
        "Forecast data from MET Norway (api.met.no), CC BY 4.0.",
        "",
        f"You get this because you are an owner of {farm['name']} in Roost and the weather "
        "warning is switched on. Turn it off on the Weather screen.",
    ]
    return "\n".join(parts)


# ---------- One farm ------------------------------------------------------------------
def assess_farm(db, farm, user_agent, now_utc):
    tz = farm_tz(farm.get("weather_tz"))
    rows = fetch_forecast(farm["weather_lat"], farm["weather_lon"], user_agent)
    hours = next_24h(rows, tz, now_utc)
    if not hours:
        raise RuntimeError("MET Norway returned no forecast hours for the next day.")

    pens = db.get("v_pens", select="house_id,name,cycle_id,cycle_label,placed_on",
                  farm_id=f"eq.{farm['id']}", active="is.true", cycle_id="not.is.null",
                  order="house_id")
    adjust = float(farm.get("coop_offset_adjust") or 0)
    results = []
    for p in pens:
        placed = date.fromisoformat(p["placed_on"])
        r = assess_pen(hours, lambda dt, placed=placed: (dt.date() - placed).days + 1, adjust)
        # The worst hot and worst cold level, apart, for the wording.
        level_hot = level_cold = "ok"
        for h in r["hours"]:
            if h["kind"] == "hot":
                level_hot = worse(level_hot, h["level"])
            elif h["kind"] == "cold":
                level_cold = worse(level_cold, h["level"])
        results.append({**r, "house_id": p["house_id"], "pen": p["name"], "cycle": p["cycle_label"],
                        "level_hot": level_hot, "level_cold": level_cold})

    worst = "ok"
    for r in results:
        worst = worse(worst, r["level"])
    return tz, hours, results, worst


def outlook_row(farm, tz, hours, pens, worst, now_utc):
    """What is saved for the app: the hours (with the oldest pen's coop
    figures, for the chart) and each pen without its hourly detail."""
    lead = max(pens, key=lambda p: p["day"]) if pens else None
    hrs = []
    for i, h in enumerate(hours):
        row = {"t": h["local"].strftime("%Y-%m-%dT%H:%M"), "out": round(h["out"], 1),
               "rh": round(h["rh"]), "cloud": None if h["cloud"] is None else round(h["cloud"])}
        if lead:
            row.update(coop=lead["hours"][i]["coop"], feels=lead["hours"][i]["feels"])
        hrs.append(row)
    return {
        "farm_id": farm["id"],
        "for_date": now_utc.astimezone(tz).date().isoformat(),
        "issued_at": now_utc.isoformat(),
        "place": farm.get("weather_place"),
        "hours": hrs,
        "pens": [{k: v for k, v in p.items() if k != "hours"} for p in pens],
        "worst": worst,
    }


# ---------- Run ------------------------------------------------------------------------
def main():
    dry = "--dry-run" in sys.argv
    db = Db(os.environ["SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])
    app_url = os.environ.get("APP_URL") or DEFAULT_APP_URL
    user_agent = (os.environ.get("WEATHER_USER_AGENT") or "").strip()
    if not user_agent:
        # Fails closed: MET Norway blocks anonymous requests, and guessing an
        # identity for the farm is not this job's to do.
        print("WEATHER_USER_AGENT is not set, so no forecast can be fetched. Add it as a "
              "repository secret: an app name and a contact email, e.g. "
              "'Roost-farm/1.0 you@example.com'.")
        return
    now_utc = datetime.now(timezone.utc)

    farms = allowed_farms(db.get("farms", select="*", weather_alerts="is.true"), dry=dry)
    if not farms:
        # Said plainly, so a quiet run is never mistaken for "no warnings".
        print("No farm has the weather warning switched on (Weather screen: tick the box, "
              "set the location, Save).")
    for farm in farms:
        if farm.get("weather_lat") is None or farm.get("weather_lon") is None:
            print(f"{farm['name']}: weather warning is on but no location is set.")
            continue
        try:
            tz, hours, pens, worst = assess_farm(db, farm, user_agent, now_utc)
        except RuntimeError as err:
            print(f"{farm['name']}: {err}")
            continue

        row = outlook_row(farm, tz, hours, pens, worst, now_utc)
        bad = [p for p in pens if p["level"] in ("warning", "danger")]
        # Emailed at the farm's chosen level: a warning, or only danger.
        at = farm.get("weather_email_level") or "warning"
        emailable = [p for p in bad if LEVELS.index(p["level"]) >= LEVELS.index(at)]
        print(f"{farm['name']}: worst today is {worst}; "
              + "; ".join(f"{p['pen']} day {p['day']} {p['level']}" for p in pens))

        if dry:
            # Each pen's figures, whatever the level, so a test run shows
            # what the model made of the day.
            for p in pens:
                print("  " + "\n  ".join(pen_lines(p)))
                print(f"    feels like up to {p['max_feels']:.1f}°C at {p['max_at']}; "
                      f"coop down to {p['min_coop']:.1f}°C at {p['min_at']}; "
                      f"too hot from {p['hot_at']:.0f}, too cold below {p['cold_at']:.0f}")
            if emailable:
                print("Subject:", subject_for(farm, pens))
                print(body_for(farm, pens, hours, app_url))
            continue

        db.upsert("weather_outlooks", row, on_conflict="farm_id,for_date")
        if not emailable:
            if bad:
                print(f"{farm['name']}: {worst} on screen only — emails are set for danger.")
            continue

        sent = db.get("weather_outlooks", select="emailed_at", farm_id=f"eq.{farm['id']}",
                      for_date=f"eq.{row['for_date']}")
        if sent and sent[0].get("emailed_at"):
            print(f"{farm['name']}: already emailed today.")
            continue
        recipients = db.rpc("farm_owner_emails", p_farm_id=farm["id"]) or []
        if not recipients:
            print(f"{farm['name']}: a warning, but no owner email to send it to.")
            continue

        user, password = os.environ["GMAIL_USER"], os.environ["GMAIL_APP_PASSWORD"]
        msg = EmailMessage()
        msg["From"] = f"Roost <{user}>"
        msg["To"] = user
        msg["Bcc"] = ", ".join(recipients)        # owners never see each other's address
        msg["Subject"] = subject_for(farm, pens)
        mark_high_priority(msg)
        msg.set_content(body_for(farm, pens, hours, app_url))
        with gmail(user, password) as smtp:
            smtp.send_message(msg)
        # Logged after the send, so a failed send is tried again next run.
        db.update("weather_outlooks", {"emailed_at": datetime.now(timezone.utc).isoformat(),
                                       "recipients": len(recipients)},
                  farm_id=f"eq.{farm['id']}", for_date=f"eq.{row['for_date']}")
        print(f"{farm['name']}: emailed {len(recipients)} owner(s).")


if __name__ == "__main__":
    main()
