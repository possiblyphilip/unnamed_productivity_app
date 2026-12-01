(function (root, factory) {
  if (typeof module === "object" && module.exports) { module.exports = factory(); }
  else { root.Help = factory(); }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // The text of the Help screen, and the list of things the app can do that it describes.
  //
  // Every item names the things it covers in `keys`:
  //   g:<type>    a gesture, as logged in js/log.js (Log.EVENT_TYPES)
  //   a:<name>    a button or action handled in js/app.js (act === "name", or data-act="name")
  //   l:<id>      a lens (LENS_IDS in js/app.js)
  //   m:<id>      a screen in the menu (item("id", ...) in menuHtml)
  // `skip` lists the ones that need no entry, each with the reason.
  //
  // tools/check-help.js reads js/app.js and fails when the app has a gesture, action, lens or menu screen that is
  // neither covered here nor skipped, and when this file names one the app no longer has. Run it after any change
  // to what a person can do. Keep the wording plain and short: it is read on a phone.

  var sections = [
    { title: "Cards", items: [
      { title: "Tap a card", keys: ["g:tap", "a:pick"],
        text: "Choose it. If it is a category (such as Eat or Move), it opens the options inside. Otherwise it counts as what you are doing next, and the next set appears." },
      { title: "Swipe a card right", keys: ["g:swipe_right"],
        text: "It does the same as tapping it. On a keyboard, use the right arrow." },
      { title: "Swipe a card left", keys: ["g:swipe_left", "a:rejectmore", "a:rejectquiet", "a:rejectsend"],
        text: "Turn it down. It asks whether you can say more or are just not feeling it. Either answer helps it choose better next time, and a replacement comes. On a keyboard, use the left arrow." },
      { title: "Press and hold a card", keys: ["g:long_press", "a:addsend"],
        text: "Doing something else? Type what you are actually doing. It is added as an option of its own and the card stays as it was. Categories cannot be held." },
      { title: "The i on a card", keys: ["a:why"],
        text: "Shows why the card is here: what it is toward, what it does for you, how long it takes, and anything it learned from your past picks." },
      { title: "Show more cards", keys: ["g:reveal"],
        text: "Swipe up, scroll, or press the down arrow to see the rest of the set." },
      { title: "Go back", keys: ["g:back"],
        text: "Inside a category, tap the empty background to go back out." },
      { title: "Press and hold the background", keys: ["g:long_press_bg", "g:now", "a:nowsend"],
        text: "Tell it what you are doing right now, even when nothing on screen matches. It notes the time and plans around it." }
    ] },
    { title: "The strip at the bottom", items: [
      { title: "Chips", keys: ["a:stats"],
        text: "These are small labels for what is next on your calendar, the weather, and the lenses that are on. Tap one to open Stats at that part." }
    ] },
    { title: "Lenses", intro: "Lenses are facts about today that the app notes with every choice you make. Over time it learns which ones matter for you and leans on them. Each can be switched on or off under Integrations.", items: [
      { title: "Sleep", keys: ["l:sleep"], text: "Shows last night's sleep. You choose about 5, 7 or 9 hours on the Integrations screen." },
      { title: "Cycle", keys: ["l:cycle"], text: "Shows where you are in your cycle, if you choose to set a day. It only shows once you have set one." },
      { title: "Moon", keys: ["l:moon"], text: "Shows today's moon phase. It is calculated." },
      { title: "Moon sign and season", keys: ["l:zodiac"], text: "Shows the moon's sign today and the sun's current season. It is calculated." },
      { title: "Your sign and the moon", keys: ["l:sign"], text: "Compares your own Sun sign with today's moon sign. It needs your birthday and is off until you switch it on." }
    ] },
    { title: "The menu", intro: "Open it with the three lines at the top left.", items: [
      { title: "Today", keys: ["m:today", "a:navmenu", "a:screen"], text: "Goes back to the cards." },
      { title: "Stats", keys: ["m:stats"], text: "Shows the numbers behind the chips: your day, body and sky." },
      { title: "Integrations", keys: ["m:integrations", "a:calconnect", "a:caldisconnect", "a:calmode", "a:locate", "a:lens"],
        text: "Connect Google Calendar, share your location for weather, switch lenses on or off, and set your birthday, sleep, cycle day and energy for today. Tap a calendar to change how it is used." },
      { title: "Install help", keys: ["m:install", "a:rediag"], text: "Checks whether the app can be added to your home screen so it opens without the address bar, and says what is missing." },
      { title: "Install app, Full screen", keys: ["a:install", "a:fullscreen"], text: "These are shown only where your browser allows them. Install adds the app to your home screen. Full screen hides the browser bars." },
      { title: "Help", keys: ["m:help"], text: "This is the screen you are reading." },
      { title: "Colors", keys: ["a:palettesheet", "a:palette"], text: "Choose a color scheme." },
      { title: "Tell it something", keys: ["a:notesheet", "a:sendnote"], text: "Write a note about what is off or what you are about to do. The next screens take it into account." },
      { title: "About me", keys: ["a:aboutsheet", "a:aboutsave", "a:aboutreplace", "a:aboutfile"],
        text: "Add text about your life and routines, pasted or from a text file. Saving adds to what is already stored. Replace everything starts over. It is read with every screen. Only on a device signed in to an account." },
      { title: "Off-plan today", keys: ["a:daysheet", "a:daymode", "a:enddaymode"],
        text: "Sick, travelling, a big day or a rough day: the cards go quiet until midnight. End it from the screen if you are back sooner." },
      { title: "Model-written screens", keys: ["a:modeltoggle"], text: "On a signed-in device the server writes each screen from your about-me text, calendar and history. Switch it off to use the built-in planner instead." },
      { title: "Export my log", keys: ["a:exportlog"], text: "Saves a file of what was shown and what you did." },
      { title: "Load my option bank", keys: ["a:bankpick", "a:removebank"], text: "Load your own set of options from a file. On a signed-in device it is stored in your account." },
      { title: "Clear data on this device", keys: ["a:clearall"], text: "Wipes what this device has saved: picks, settings and notes. It also signs this device out, so you would need a new setup link. Your account on the server is not touched. It asks first." }
    ] },
    { title: "Setup reminders", items: [
      { title: "Connect calendar, Share location, Add About me", keys: ["a:snoozeask"], text: "If any of these is missing, a card at the top of the first screen asks for it, one at a time. Not now quiets that one for three days." }
    ] }
  ];

  // Things that need no entry on the Help screen.
  var skip = {
    "g:nav": "moving between screens inside the planner is not something a person does on purpose",
    "g:now_cancel": "closing the right-now sheet",
    "g:add_cancel": "closing the add sheet",
    "g:add_pick": "the result of adding an option, described under press and hold",
    "g:reject_reason": "the result of turning a card down, described under swipe left",
    "a:closesheet": "closes any sheet",
    "a:retrynext": "the Try again button when a screen could not be written",
    "a:time": "the test strip (#test only)",
    "a:resetday": "the test strip (#test only)",
    "a:hidetest": "the test strip (#test only)",
    "a:drawer": "the test strip (#test only)",
    "a:clearhistory": "the test strip (#test only)",
    "a:nav": "a handler in app.js that no button uses",
    "a:reveal": "a handler in app.js that no button uses (revealing is covered by the swipe-up gesture)"
  };

  return { sections: sections, skip: skip };
});
