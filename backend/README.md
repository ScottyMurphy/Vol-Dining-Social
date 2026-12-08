## Backend setup

1. Install packages:
   cd backend
   npm install


2. Start the server:
   node index.js


## Signing in on Frontend

Run the local host while the backend is running. Use @vols.utk.edu test emails or just use admin@test. 
Passwords need to be at least 8 characters.

## Crowd reports

Signed-in users can submit a crowd level for `rocky-top`, `stokely`, or
`southern-kitchen`. Send the level as `low`, `medium`, `high`, or `very-high`
to `POST /api/crowd/:locationId` with the login token in a `Bearer` authorization
header. `GET /api/crowd/:locationId` returns the average crowd level and report
count from the last two hours, plus the signed-in user's current report. Reports
are cleared every day at 10:30 PM Eastern Time; submissions are unavailable from
10:30 PM until 7:00 AM Eastern Time.

## Dining hall reviews

Signed-in users can rate cleanliness and service from 1 to 5 for
`rocky-top`, `stokely`, or `southern-kitchen`. Send both integer ratings in
`cleanliness` and `service` fields to `POST /api/reviews/:locationId` with the
login token in a `Bearer` authorization header. A user's ratings are updated
when they submit again. Ratings expire 48 hours after their most recent
submission. `GET /api/reviews/:locationId` returns the average cleanliness and
service ratings, the review count, and the signed-in user's current ratings.

## Food preferences

Signed-in users can retrieve their saved preferences from `GET /api/preferences`
and update them with `PUT /api/preferences` using a `Bearer` authorization
header. Send both arrays in the request body, for example:

```json
{
  "dietary": ["vegan", "low_calorie"],
  "allergen": ["gluten_free"]
}
```

Supported dietary values are `low_calorie`, `vegan`, and `vegetarian`.
Supported allergen values are `gluten_free`. Preferences are stored with the
user's account.
