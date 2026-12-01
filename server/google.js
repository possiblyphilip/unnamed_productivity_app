"use strict";
// Google OAuth (authorization-code flow, offline) and Calendar reads. fetch and the clock are
// injected so tests run without a network.
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

function authUrl(cfg, redirectUri, state) {
  const q = new URLSearchParams({
    client_id: cfg.clientId, redirect_uri: redirectUri, response_type: "code", scope: SCOPE,
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state
  });
  return "https://accounts.google.com/o/oauth2/v2/auth?" + q;
}
async function tokenCall(fetchFn, cfg, params) {
  const r = await fetchFn("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, ...params })
  });
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, body };
}
const exchangeCode = (f, cfg, code, redirectUri) => tokenCall(f, cfg, { grant_type: "authorization_code", code, redirect_uri: redirectUri });
const refresh = (f, cfg, refreshToken) => tokenCall(f, cfg, { grant_type: "refresh_token", refresh_token: refreshToken });

// Local calendar date (YYYY-MM-DD) of an instant in a time zone, and that zone's local midnight as an instant.
function localDate(ms, tz) { return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms); }
function localHour(ms, tz) { return Number(new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", hour12: false }).format(ms)) % 24; }
function offsetMs(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(ms).map((x) => [x.type, x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}
function midnight(dateStr, tz) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  return guess - offsetMs(guess - offsetMs(guess, tz), tz);
}
function addDays(dateStr, n) { const [y, m, d] = dateStr.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); }

async function gget(fetchFn, accessToken, url) {
  const r = await fetchFn(url, { headers: { authorization: "Bearer " + accessToken } });
  if (!r.ok) { const e = new Error("calendar " + r.status); e.status = r.status; throw e; }
  return r.json();
}
// Every calendar the person can read, as small plain records.
async function fetchCalendarList(fetchFn, accessToken) {
  const data = await gget(fetchFn, accessToken, "https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=reader&maxResults=100&fields=items(id,summary,summaryOverride,primary)");
  return (data.items || []).map((c) => ({ id: c.id, name: c.summaryOverride || c.summary || c.id, primary: !!c.primary }));
}
// Events from every calendar for [today, today + 2 days) local. Each carries its calendar's id so the phone can apply
// the per-calendar modes. One calendar failing does not lose the rest; it is named in `failed`.
async function fetchEvents(fetchFn, accessToken, tz, now) {
  const today = localDate(now, tz);
  const calendars = await fetchCalendarList(fetchFn, accessToken);
  const failed = [];
  const lists = await Promise.all(calendars.map(async (c) => {
    const q = new URLSearchParams({
      timeMin: new Date(midnight(today, tz)).toISOString(), timeMax: new Date(midnight(addDays(today, 2), tz)).toISOString(),
      singleEvents: "true", orderBy: "startTime", maxResults: "100", timeZone: tz,
      fields: "items(id,iCalUID,status,summary,location,start,end,transparency,attendees(self,responseStatus))"
    });
    try { return (await gget(fetchFn, accessToken, "https://www.googleapis.com/calendar/v3/calendars/" + encodeURIComponent(c.id) + "/events?" + q)).items || []; }
    catch (e) { if (e.status === 401) { throw e; } failed.push(c.name); return []; }
  }));
  if (calendars.length && failed.length === calendars.length) { const e = new Error("calendar events failed"); e.status = 502; throw e; }
  const events = [];
  calendars.forEach((c, i) => {
    for (const e of lists[i]) {
      if (e.status === "cancelled" || (e.attendees || []).some((a) => a.self && a.responseStatus === "declined")) { continue; }
      const allDay = !!(e.start && e.start.date);
      events.push({
        id: e.id, uid: e.iCalUID || e.id, cal: c.id, title: e.summary || "", location: e.location || "", allDay, free: e.transparency === "transparent",
        start: allDay ? e.start.date : e.start.dateTime, end: allDay ? e.end.date : e.end.dateTime
      });
    }
  });
  events.sort((x, y) => (x.start < y.start ? -1 : x.start > y.start ? 1 : 0));
  return { events, calendars, failed };
}
module.exports = { authUrl, exchangeCode, refresh, fetchEvents, localDate, localHour, midnight, addDays };
