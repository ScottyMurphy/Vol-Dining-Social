function removeExpiredReviews(db) {
  db.prepare(`
    DELETE FROM dining_hall_reviews
    WHERE julianday(submitted_at) < julianday('now', '-2 days')
  `).run();
}

function startReviewCleanupScheduler(db) {
  removeExpiredReviews(db);
  const timer = setInterval(() => removeExpiredReviews(db), 60 * 60 * 1000);
  timer.unref();
}

module.exports = { removeExpiredReviews, startReviewCleanupScheduler };
