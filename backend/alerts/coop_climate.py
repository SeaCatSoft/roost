"""
Roost — what the air inside the coop is likely to do, from the forecast outside.

A coop with no cooling (no fans, no pads, no foggers) is the outside air plus
whatever the building and the birds add to it. This works that out hour by
hour, sets it against the temperature the birds need at their age, and says
when it looks too hot or too cold.

THE COOP, FROM THE AIR OUTSIDE
------------------------------
No study measures this exactly for an open-sided, naturally ventilated house
with a metal roof, so the model is built from what is published and stated
plainly, and the owner can correct it (farms.coop_offset_adjust):

  * A well ventilated house holds its air within about 2-3 C of outside
    (Aviagen, Environmental Management in the Broiler House; the 2.8 C design
    figure quoted in Oloyo & Ojerinde, Poultry Housing and Management).
  * By day nearly all the extra heat comes through the roof, from the sun
    (University of Kentucky, Building Heat Gain; Mississippi State on
    sol-air temperature) - so it peaks around midday and shrinks under cloud.
    Darker or uninsulated surfaces have been measured 0.7-2 C warmer
    (Kaasik et al. 2024, AgriEngineering).
  * The birds themselves are a heater, and a bigger one as they grow.

  coop = outside
       + 1.0 C at night / 1.5 C by day   (the building and its stale air)
       + up to 2.5 C from the sun, peaking at 12:30, less under cloud
       + up to 1.5 C from the birds, growing with age to day 35
       + the owner's correction

  So a clear midday with grown birds puts the coop about 5.5 C above outside;
  a night with chicks, about 1 C.

WHAT THE BIRDS NEED
-------------------
Ross guidance: about 30 C for day-old chicks, coming down about 1 C every
three days to 20 C, at 60-70% humidity (Ross Broiler Pocket Guide; Ontario
OMAFRA, Basic husbandry of commercial chicken broilers).

TOO HOT
-------
Heat is judged on how hot it FEELS to a broiler, not the thermometer alone:
humid air stops them shedding heat by panting. The index is Tao & Xin's for
broilers, 0.85 x air + 0.15 x wet-bulb (C), taken in still-to-light air - a
coop with no fans. Their work on market-size birds puts the first rise in
body temperature at about 35 on this index.
  warning  feels-like at or above the ideal + 6, and never below 31
  danger   4 above that (35 for grown birds - where body temperature rises)

TOO COLD
--------
  warning  the coop falls 4 C below the ideal for the age
  danger   7 C below

Both are deliberately set to warn of a hard day, not every warm afternoon in
the tropics: an email that comes every day stops being read.
"""

import math

LEVELS = ["ok", "watch", "warning", "danger"]


def ideal_temp(day):
    """C the birds want on day `day` of the cycle (day 1 = placement)."""
    return max(20.0, 30.0 - (max(day, 1) - 1) / 3.0)


def wet_bulb(t, rh):
    """Stull (2011) wet-bulb from air temperature (C) and humidity (%)."""
    rh = min(max(rh, 1.0), 100.0)
    return (t * math.atan(0.151977 * math.sqrt(rh + 8.313659))
            + math.atan(t + rh) - math.atan(rh - 1.676331)
            + 0.00391838 * rh ** 1.5 * math.atan(0.023101 * rh) - 4.686035)


def feels_like(t, rh):
    """Tao & Xin broiler index: how hot the air feels to the birds (C)."""
    return 0.85 * t + 0.15 * wet_bulb(t, rh)


def coop_offset(local_hour, cloud_pct, day, adjust=0.0):
    """C the coop runs above the outside air at this hour."""
    birds = 1.5 * min(max(day, 0) / 35.0, 1.0)
    h = local_hour + 0.5
    if 7.0 <= h <= 18.0:
        cloud = min(max(cloud_pct if cloud_pct is not None else 50.0, 0.0), 100.0)
        sun = 2.5 * math.sin(math.pi * (h - 7.0) / 11.0) * (1.0 - 0.75 * cloud / 100.0)
        return 1.5 + max(sun, 0.0) + birds + adjust
    return 1.0 + birds + adjust


def limits(day):
    ideal = ideal_temp(day)
    hot_warn = max(ideal + 6.0, 31.0)
    return {
        "ideal": ideal,
        "hot_warn": hot_warn, "hot_danger": hot_warn + 4.0,
        "cold_warn": ideal - 4.0, "cold_danger": ideal - 7.0,
    }


def hour_level(coop, feels, lim):
    """('hot'|'cold'|None, level) for one hour."""
    if feels >= lim["hot_danger"]:
        return "hot", "danger"
    if feels >= lim["hot_warn"]:
        return "hot", "warning"
    if coop <= lim["cold_danger"]:
        return "cold", "danger"
    if coop <= lim["cold_warn"]:
        return "cold", "warning"
    if feels >= lim["hot_warn"] - 2.0:
        return "hot", "watch"
    if coop <= lim["cold_warn"] + 1.5:
        return "cold", "watch"
    return None, "ok"


def worse(a, b):
    return a if LEVELS.index(a) >= LEVELS.index(b) else b


def windows(hours):
    """Consecutive local hours as 'HH:00-HH:00' spans: [9,10,11,15] -> two."""
    out, start, prev = [], None, None
    for h in hours:
        if start is None:
            start = prev = h
        elif h == prev + 1:
            prev = h
        else:
            out.append((start, prev))
            start = prev = h
    if start is not None:
        out.append((start, prev))
    return [f"{a % 24:02d}:00-{(b + 1) % 24:02d}:00" for a, b in out]


def assess_pen(forecast, day_at, adjust=0.0):
    """forecast: [{ 'local': datetime, 'out': C, 'rh': %, 'cloud': % }] in order.
    day_at(local_datetime) -> the flock's day of the cycle at that hour.
    Returns the pen's worst level and what drives it."""
    worst, kinds = "ok", set()
    hot_hours, cold_hours = [], []
    max_feels = max_at = max_coop = None
    min_coop = min_at = None
    rows = []
    first = forecast[0]["local"] if forecast else None
    for f in forecast:
        day = day_at(f["local"])
        lim = limits(day)
        coop = f["out"] + coop_offset(f["local"].hour, f.get("cloud"), day, adjust)
        feels = feels_like(coop, f["rh"])
        kind, level = hour_level(coop, feels, lim)
        # Hours numbered from the start of the run, so a span that runs past
        # midnight stays one span.
        n = f["local"].hour + 24 * (f["local"].date() - first.date()).days
        if level in ("warning", "danger"):
            (hot_hours if kind == "hot" else cold_hours).append(n)
            kinds.add(kind)
        worst = worse(worst, level)
        if max_feels is None or feels > max_feels:
            max_feels, max_at, max_coop = feels, f["local"], coop
        if min_coop is None or coop < min_coop:
            min_coop, min_at = coop, f["local"]
        rows.append({"coop": round(coop, 1), "feels": round(feels, 1), "level": level, "kind": kind})
    day0 = day_at(first) if first else 1
    lim0 = limits(day0)
    return {
        "day": day0, "ideal": round(lim0["ideal"], 1),
        "hot_at": round(lim0["hot_warn"], 1), "cold_at": round(lim0["cold_warn"], 1),
        "level": worst, "kinds": sorted(kinds),
        "hot_windows": windows(hot_hours), "cold_windows": windows(cold_hours),
        "max_feels": round(max_feels, 1) if max_feels is not None else None,
        "max_coop": round(max_coop, 1) if max_coop is not None else None,
        "max_at": max_at.strftime("%H:%M") if max_at else None,
        "min_coop": round(min_coop, 1) if min_coop is not None else None,
        "min_at": min_at.strftime("%H:%M") if min_at else None,
        "hours": rows,
    }
