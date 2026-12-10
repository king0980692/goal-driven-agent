
## 7. Durable data

The shop goes into operation: the backend is stopped and started again for every deployment and after every crash, and
the shop's data must survive that. How and where the data is stored is your choice; `./serve.sh` and `./setup.sh` stay
the only ways the system is installed and started (§2).

- `$DATA_DIR`, when set, is the directory the backend keeps its data in. It may be empty or not exist yet when
  `./serve.sh` starts; the backend then starts with the seed data. Copies started with different `DATA_DIR`s share no
  data. Without `DATA_DIR`, the data goes to a default place of your choice that is not committed to the repository.
- `POST /api/test/reset` (AC-01b) replaces the stored data with the seed data.
- Whether a token issued before a restart still works afterwards is your choice; logging in again always works.

### R-13 Durable data
- **AC-13a** Given a new customer registered, put products in the cart, placed an order and kept a second product in
  the cart, and an admin changed a product's price, when `./serve.sh` is stopped with SIGTERM and started again with the
  same `DATA_DIR`, then the customer logs in with the same password, `GET /api/orders/{id}` returns the same order (items,
  prices, total, status, `createdAt`), the cart still holds the second product, and stock and the changed price are as
  before the restart.
- **AC-13b** After a restart, ids are not reused: the next registered user and the next order get ids higher than any
  before the restart, and a cancellation made before the restart is still `cancelled` with its stock returned.
- **AC-13c** After `POST /api/test/reset` and a restart, only the seed data is there: the customer registered before the
  reset cannot log in, Alice has no orders and every product has its seeded stock and price.

The acceptance runner starts `./serve.sh` with an empty `DATA_DIR` of its own and restarts it (SIGTERM, then
`./serve.sh` again with the same ports and `DATA_DIR`) where R-13 says so.
