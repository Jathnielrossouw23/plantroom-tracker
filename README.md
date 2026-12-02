# 7 Enterprise Way – plantroom tracker
Live tracker for plantrooms: not started → started → built → shipped → on site → in place.
Each plantroom has a QR code (`/go/<id>`); scanning it with a phone camera moves it to its next stage.
The warehouse 3D model is NOT in this repo; it is uploaded to the database (`PUT /admin/model`).
Env: DATABASE_URL, ACCESS_KEY, ADMIN_KEY.
