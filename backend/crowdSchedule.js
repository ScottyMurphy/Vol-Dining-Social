const TIME_ZONE = "America/New_York";
const RESET_MINUTES = 22 * 60 + 30;
const REPORTS_OPEN_MINUTES = 7 * 60;

const easternFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function getEasternClock(date) {
  const parts = Object.fromEntries(
    easternFormatter.formatToParts(date).map(({ type, value }) => [type, value])
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour);
  const minute = Number(parts.minute);

  return {
    year,
    month,
    day,
    hour,
    minute,
    minutes: hour * 60 + minute,
    dateKey: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

function getDateKey(year, month, day) {
  return [
    String(year).padStart(4, "0"),
    String(month).padStart(2, "0"),
    String(day).padStart(2, "0"),
  ].join("-");
}

function getPreviousDateKey(year, month, day) {
  const previous = new Date(Date.UTC(year, month - 1, day - 1));
  return getDateKey(
    previous.getUTCFullYear(),
    previous.getUTCMonth() + 1,
    previous.getUTCDate()
  );
}

function getMostRecentResetKey(date) {
  const clock = getEasternClock(date);
  return clock.minutes >= RESET_MINUTES
    ? clock.dateKey
    : getPreviousDateKey(clock.year, clock.month, clock.day);
}

function isCrowdReportingAllowed(date) {
  const minutes = getEasternClock(date).minutes;
  return minutes >= REPORTS_OPEN_MINUTES && minutes < RESET_MINUTES;
}

function getEasternTimestamp(year, month, day, hour, minute) {
  const targetWallTime = Date.UTC(year, month - 1, day, hour, minute);
  let timestamp = targetWallTime;

  for (let attempt = 0; attempt < 3; attempt++) {
    const clock = getEasternClock(new Date(timestamp));
    const representedWallTime = Date.UTC(
      clock.year,
      clock.month - 1,
      clock.day,
      clock.hour,
      clock.minute
    );
    const difference = targetWallTime - representedWallTime;
    if (difference === 0) break;
    timestamp += difference;
  }

  return timestamp;
}

function getNextResetTimestamp(date) {
  const clock = getEasternClock(date);
  const isResetDueToday = clock.minutes < RESET_MINUTES;
  const target = isResetDueToday
    ? { year: clock.year, month: clock.month, day: clock.day }
    : (() => {
        const nextDay = new Date(Date.UTC(clock.year, clock.month - 1, clock.day + 1));
        return {
          year: nextDay.getUTCFullYear(),
          month: nextDay.getUTCMonth() + 1,
          day: nextDay.getUTCDate(),
        };
      })();

  return getEasternTimestamp(target.year, target.month, target.day, 22, 30);
}

function reconcileCrowdReportReset(db, date = new Date()) {
  const resetKey = getMostRecentResetKey(date);
  const state = db.prepare("SELECT reset_date FROM crowd_reset_state WHERE id = 1").get();

  if (!state) {
    const minutes = getEasternClock(date).minutes;
    const resetHasPassed = minutes >= RESET_MINUTES || minutes < REPORTS_OPEN_MINUTES;
    const initialize = db.transaction(() => {
      if (resetHasPassed) db.prepare("DELETE FROM crowd_reports").run();
      db.prepare("INSERT INTO crowd_reset_state (id, reset_date) VALUES (1, ?)").run(resetKey);
    });
    initialize();
    return resetHasPassed;
  }

  if (state.reset_date >= resetKey) return false;

  const reset = db.transaction(() => {
    db.prepare("DELETE FROM crowd_reports").run();
    db.prepare("UPDATE crowd_reset_state SET reset_date = ? WHERE id = 1").run(resetKey);
  });
  reset();
  return true;
}

function startCrowdReportResetScheduler(db) {
  reconcileCrowdReportReset(db);

  function scheduleNextReset() {
    const now = new Date();
    const delay = Math.max(0, getNextResetTimestamp(now) - now.getTime());
    const timer = setTimeout(() => {
      reconcileCrowdReportReset(db);
      scheduleNextReset();
    }, delay);
    timer.unref();
  }

  scheduleNextReset();
}

module.exports = {
  getMostRecentResetKey,
  getNextResetTimestamp,
  isCrowdReportingAllowed,
  reconcileCrowdReportReset,
  startCrowdReportResetScheduler,
};
