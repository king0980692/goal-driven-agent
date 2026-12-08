
## 6. Change request: product reviews

Added after the first release. Customers who bought a product can review it, and everyone sees the reviews on the
product page. `openapi.json` 1.1.0 adds `GET` and `POST /api/products/{id}/reviews` and the error code
`ALREADY_REVIEWED`; everything that worked before must keep working.

### R-12 Product reviews
- **AC-12a** `GET /api/products/{id}/reviews` of a product without reviews returns `{"items":[],"count":0,"average":null}`;
  an unknown product returns 404 `NOT_FOUND`.
- **AC-12b** A user with a placed order containing the product posts `{"rating":5,"comment":"..."}` and gets 201 with
  the review: its id, `productId`, `userId`, `author` (the user's name), `rating`, `comment` and an ISO 8601
  `createdAt`. The product's review list then contains it.
- **AC-12c** A user who has not bought the product, or whose only order with it is cancelled, gets 403 `FORBIDDEN`.
- **AC-12d** A second review of the same product by the same user returns 409 `ALREADY_REVIEWED`.
- **AC-12e** A `rating` that is not an integer from 1 to 5 (`0`, `6`, `4.5`, `"5"`), a missing, blank or longer than 500
  characters `comment` returns 400 `VALIDATION_ERROR`; without a valid token 401 `UNAUTHORIZED`; an unknown product 404
  `NOT_FOUND`.
- **AC-12f** The list is newest (highest id) first; `count` is the number of reviews and `average` the mean rating
  rounded to one decimal (ratings 5, 4, 4 → 4.3).
- **AC-12g** `POST /api/test/reset` removes all reviews.
- **AC-12h** `/products/<id>` shows `review-summary`: `No reviews yet` without reviews, otherwise the average with one
  decimal, `out of 5` and the count, e.g. `4.5 out of 5 (2 reviews)` or `5.0 out of 5 (1 review)`; and one `review-item`
  per review, newest first. Logged out there is no `review-form`.
- **AC-12i** Logged in as a buyer, choosing a rating in `review-rating-input`, writing `review-comment-input` and clicking
  `review-submit` shows the new review as the first `review-item` and updates `review-summary`.
- **AC-12j** Logged in as a user who has not bought the product, submitting shows `review-error` and adds no
  `review-item`.

UI additions to `/products/<id>`: `review-summary`; one `review-item` per review with attribute `data-review-id`,
containing `review-author`, `review-rating` (`N/5`, e.g. `4/5`) and `review-comment`; `review-form` (only when logged
in) containing `review-rating-input` (a `<select>` with values `1` to `5`), `review-comment-input` (a `<textarea>`),
`review-submit` (a button) and, after a failed submission, `review-error`.
