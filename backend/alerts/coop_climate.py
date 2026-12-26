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
Ross's own table (Ross Broiler Pocket Guide 2015, p14; Ross Broiler
Management Handbook 2025, Appendix 2): the air temperature birds need at
each age depends on the humidity, because humid air feels warmer. At 60%
humidity day-old chicks need 30.8 C, coming down to 20.7 C by 27 days; at
70%, 29.2 C down to 19.3 C. Read here by age and the forecast's own
humidity, between the table's points, and held at the 27-day figure after.
Day 1 of a Roost cycle is day-old (age 0) in the table.

TOO HOT
-------
Heat is judged on how hot it FEELS to a broiler, not the thermometer alone:
humid air stops them shedding heat by panting (by 27 C panting is how they
lose most heat - Ross Handbook 2025, Bird Heat Loss). The index is Tao &
Xin's for broilers, 0.85 x air + 0.15 x wet-bulb (C), taken in still-to-light
air - a coop with no fans. Their work on market-size birds puts the first
rise in body temperature at about 35 on this index. The humidity is in the
index, so the ideal it is measured against is the one at 60%.
  warning  feels-like at or above the ideal (at 60%) + 6, never below 31
  danger   4 above that (35 for grown birds - where body temperature rises)

TOO COLD
--------
Against the ideal at the hour's own humidity:
  warning  the coop falls 4 C below it
  danger   7 C below

Both are deliberately set to warn of a hard day, not every warm afternoon in
the tropics: an email that comes every day stops being read.
"""

import math

LEVELS = ["ok", "watch", "warning", "danger"]


# Ross: dry-bulb C needed at each age (days) for each relative humidity (%).
ROSS_AGES = [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]
ROSS_TEMP = {
    40: [36.0, 33.7, 32.5, 31.3, 30.2, 29.0, 27.7, 26.9, 25.7, 24.8],
    50: [33.2, 31.2, 29.9, 28.6, 27.8, 26.8, 25.5, 24.7, 23.5, 22.7],
    60: [30.8, 28.9, 27.7, 26.7, 25.7, 24.8, 23.6, 22.7, 21.7, 20.7],
    70: [29.2, 27.3, 26.0, 25.0, 24.0, 23.0, 21.9, 21.3, 20.2, 19.3],
    80: [27.0, 26.0, 24.0, 23.0, 23.0, 22.0, 21.0, 20.0, 19.0, 18.0],
}


def _by_age(row, age):
    if age <= ROSS_AGES[0]:
        return row[0]
    if age >= ROSS_AGES[-1]:
        return row[-1]
    for i in range(len(ROSS_AGES) - 1):
        a, b = ROSS_AGES[i], ROSS_AGES[i + 1]
        if a <= age <= b:
            return row[i] + (row[i + 1] - row[i]) * (age - a) / (b - a)


def ideal_temp(day, rh=None):
    """C the birds want on day `day` of the cycle (day 1 = placement, which is
    day-old), at humidity `rh` % - Ross's table; at 60% when not given."""
    age = max(day - 1, 0)
    h = 60.0 if rh is None else min(max(float(rh), 40.0), 80.0)
    lo = min(int(h // 10 * 10), 70)
    hi = lo + 10
    t_lo, t_hi = _by_age(ROSS_TEMP[lo], age), _by_age(ROSS_TEMP[hi], age)
    return t_lo + (t_hi - t_lo) * (h - lo) / 10.0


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


def limits(day, rh=None):
    """Heat against the ideal at 60% (the heat index already counts the
    humidity); cold against the ideal at the hour's own humidity."""
    ideal = ideal_temp(day, rh)
    hot_warn = max(ideal_temp(day) + 6.0, 31.0)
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
        lim = limits(day, f["rh"])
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
    # What the day's summary quotes: the ideal at the day's average humidity.
    avg_rh = sum(f["rh"] for f in forecast) / len(forecast) if forecast else None
    lim0 = limits(day0, avg_rh)
    return {
        "day": day0, "ideal": round(lim0["ideal"], 1),
        "rh": round(avg_rh) if avg_rh is not None else None,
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
