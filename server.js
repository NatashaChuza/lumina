require("dotenv").config();
const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');
const cors = require('cors');
const userRoutes = require('./routes/userRoutes');

const app = express();
const port = process.env.PORT || 5000;

app.use(cors({
    origin: "http://localhost:3000",
    credentials: true,
}))

// Keep the raw body so Lenco webhook signatures can be checked.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "build")));

app.use('/api', userRoutes);

app.get("/{*any}", (req, res) => {
    res.sendFile(path.join(__dirname, "build", "index.html"));
});

require('./controllers/orderController').startPaymentChecks();

app.listen(port,() => {
  console.log(`Server running at http://localhost:${port}`);
});


