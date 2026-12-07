(function (root, factory) {
  if (typeof module === "object" && module.exports) { module.exports = factory(); }
  else { root.Log = factory(); }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // The impression log. One record per set of cards put in front of the person, kept whether or not
  // they did anything with it. It is raw material, separate from the learner's `offers`: nothing here
  // is interpreted. See MODEL.md, "Impression log".
  //
  // An impression holds:
  //   id, node, t0, t1        when the set appeared and when it was left
//   day, load, bank         local date, page-load id (a reload starts a new one), bank in use ("built-in" or the bank id)
  //   visit                   visit id: a new one after 30 minutes with no impression opened and nothing done (kept across reloads)
  //   slice, dow, minutes     weekday or weekend by daypart, day of week, minute of the day
  //   lenses                  every lens state that is true now, enabled or not, with raw values
  //   cards                   every card on the node in the order planned, with position, whether it
  //                           was on screen or below, when it first came into view (seenAt, null if never) and
  //                           how many ms it was in view while the set was showing (ms)
  //   views                   [start, end] intervals in which the set was actually on screen
  //   events                  what the person did, in order (see EVENT_TYPES)
  //   outcome                 picked, rejected, back, nav, expired (clock moved on), left (page closed or reloaded), or open while still showing
  //   pick                    option id picked or rejected, when there was one (an added option has an id of its own, "added:..."; the event keeps `card`/`from`, the card that was pressed)

  var EVENT_TYPES = ["tap", "swipe_right", "swipe_left", "long_press", "long_press_bg", "swipe_up", "swipe_down", "double_tap_bg", "now", "now_cancel", "replace", "back", "nav", "reject_reason"];
  var VISIT_GAP = 30 * 60 * 1000;
  var OUTCOMES = { tap: "picked", swipe_right: "picked", add_pick: "picked", back: "back", nav: "nav" };

  function create(opts) {
    var o = Object.assign({ max: 1500 }, opts || {});
    var list = (o.list || []).slice();
    // A set still open from an earlier page load was left when the page closed or reloaded.
    list.forEach(function (r) {
      if (r.outcome === "open") {
        var last = r.views.length ? r.views[r.views.length - 1][1] : r.t0;
        r.t1 = r.t1 || last; r.outcome = "left";
      }
    });
    var cur = null, seq = 0, viewing = false;
    // One id per page load, so a screen that comes back after a reload is not mistaken for one that was ignored.
    var load = o.load || (Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    // The visit carries over a reload if the last thing recorded was within the gap; otherwise it is a new one.
    var visit = null, lastAct = 0;
    list.forEach(function (r) {
      var t = Math.max(r.t0 || 0, r.t1 || 0, (r.views.length ? r.views[r.views.length - 1][1] : 0) || 0, (r.events.length ? r.events[r.events.length - 1].t : 0) || 0);
      if (r.visit && t >= lastAct) { visit = r.visit; lastAct = t; }
    });
    function touch(now) {
      if (!visit || now - lastAct > VISIT_GAP) { visit = "v" + now.toString(36) + Math.random().toString(36).slice(2, 5); }
      lastAct = now;
    }
    function dayOf(t) { var d = new Date(t); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }

    function id(now) { seq += 1; return now.toString(36) + "-" + seq; }
    function trim() { if (list.length > o.max) { list = list.slice(list.length - o.max); } }

    // Start a new impression if the node is not the one already open. Closes the old one as expired.
    // info: { node, key, slice, dow, minutes, lenses, ctx, source, cards: [{ option, card, active, onScreen }] }
    function open(info, now) {
      if (cur && cur.key === info.key) { return cur; }
      close(now, "expired");
      touch(now);
      cur = {
        id: id(now), key: info.key, node: info.node, t0: now, t1: null,
        day: dayOf(now), load: load, visit: visit, bank: info.bank || null,
        slice: info.slice, dow: info.dow, minutes: info.minutes,
        lenses: info.lenses, ctx: info.ctx, source: info.source,
        cards: info.cards.map(function (c, i) {
          return { card: c.card, option: c.option, pos: i, active: !!c.active, onScreen: !!c.onScreen, seenAt: null, ms: 0 };
        }),
        views: [], events: [], outcome: "open", pick: null
      };
      list.push(cur);
      trim();
      viewing = false;
      return cur;
    }

    // Tell the log whether the set is on screen right now. Each stretch of looking is one view.
    // seen (optional): { cardId: true } for the cards actually inside the window right now, so a card pushed
    // below the edge is not counted as looked at. Left out, every card counted as on screen is taken as in view.
    function look(visible, now, seen) {
      if (!cur) { return; }
      function inView(c) { return c.onScreen && (!seen || !!seen[c.card]); }
      if (visible && !viewing) {
        cur.views.push([now, now]);
        viewing = true;
      } else if (viewing) {
        var v = cur.views[cur.views.length - 1];
        var gap = Math.max(0, now - v[1]);
        if (gap) { cur.cards.forEach(function (c) { if (inView(c)) { c.ms = (c.ms || 0) + gap; } }); }
        v[1] = now;
        if (!visible) { viewing = false; }
      }
      if (visible) { cur.cards.forEach(function (c) { if (inView(c) && c.seenAt === null) { c.seenAt = now; } }); }
    }

    // A card, or every card, was swapped for ones that had been waiting. The new ones are on screen from now.
    function replace(now, scope, out, inn, dir) {
      if (!cur) { return; }
      cur.cards.forEach(function (c) { if (inn.indexOf(c.card) >= 0 && !c.onScreen) { c.onScreen = true; c.seenAt = viewing ? now : null; } });
      act("replace", { scope: scope, out: out, in: inn, dir: dir || "forward" }, now);
    }

    // Record something the person did. Picks, backs and navigation also end the impression.
    // The caller passes: card (card id), option (option id), how, dx, reason, text-free detail only.
    function act(type, detail, now) {
      if (!cur) { return; }
      var e = Object.assign({ t: now, type: type }, detail || {});
      cur.events.push(e);
      touch(now);
      if (type === "swipe_left" || type === "long_press" || type === "long_press_bg" || type === "now" || type === "now_cancel") { return; }
      if (type === "reject_reason") { close(now, "rejected", detail && detail.option); return; }
      if (OUTCOMES[type]) { close(now, OUTCOMES[type], detail && detail.option); }
    }

    function close(now, outcome, pick) {
      if (!cur) { return; }
      look(false, now);
      cur.t1 = now;
      cur.outcome = outcome || cur.outcome;
      if (pick) { cur.pick = pick; }
      cur = null;
      viewing = false;
    }

    function current() { return cur; }
    function all() { return list; }
    function clear() { list = []; cur = null; viewing = false; }
    // Drop impressions from `since` on (a replayed day in testing).
    function dropSince(since) { list = list.filter(function (r) { return r.t0 < since; }); if (cur && cur.t0 >= since) { cur = null; viewing = false; } }
    // How much attention a set got. Raw outcomes stay as recorded; this is a reading of them.
    //   acted    picked, rejected, went back or navigated
    //   looked   on screen for at least 3 seconds, then expired or left without action
    //   glanced  barely on screen, so it says little about the options
    function attention(r) {
      if (r.outcome === "picked" || r.outcome === "rejected" || r.outcome === "back" || r.outcome === "nav") { return "acted"; }
      return dwellMs(r) >= 3000 ? "looked" : "glanced";
    }
    function viewCount(r) { return r.views.length; }
    function dwellMs(r) { return r.views.reduce(function (s, v) { return s + (v[1] - v[0]); }, 0); }

    return { open: open, look: look, replace: replace, act: act, close: close, current: current, all: all, clear: clear, dropSince: dropSince, viewCount: viewCount, dwellMs: dwellMs, attention: attention, load: function () { return load; } };
  }

  return { create: create, EVENT_TYPES: EVENT_TYPES };
});
