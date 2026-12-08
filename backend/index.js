require("dotenv").config();

const express = require("express");
const cors = require("cors");
const db = require("./db");
const { startCrowdReportResetScheduler } = require("./crowdSchedule");
const { startReviewCleanupScheduler } = require("./reviewRetention");

const authRoutes = require("./routes/auth");
const crowdRoutes = require("./routes/crowd");
const reviewRoutes = require("./routes/review");
const communityRoutes = require("./routes/community");

const {
  scrapeLocations,
  scrapeMenu,
} = require("./scraper/utkDining");

const {
  getAllMenus,
  getMenu,
  getCurrentMeal,
} = require("./menus");

const app = express();

startCrowdReportResetScheduler(db);
startReviewCleanupScheduler(db);

app.use(cors());
app.use(express.json());

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.get("/api/dining", async (req, res) => {
  try {
    const locations = await scrapeLocations();

    res.json(locations);
  } catch (error) {
    console.error("DINING SCRAPER ERROR:", error);

    res.status(500).json({
      error: "Failed to retrieve dining information",
      details: error.message,
    });
  }
});

// All dining hall menus
app.get("/api/menus", (req, res) => {
  res.json(getAllMenus());
});

// Current meal period
app.get("/api/menus/current-meal", (req, res) => {
  res.json({
    meal: getCurrentMeal(),
  });
});

// Current meal menu for one dining hall
app.get("/api/menus/:hallId/current", async (req, res) => {
  try {
    const hallId = req.params.hallId;
    const currentMeal = getCurrentMeal();

    const liveDiningHalls = {
      "rocky-top": {
        name: "Rocky Top",
        menuUrl:
          "https://dining.utk.edu/vendor/rocky-top-dining-hall/",
      },

      stokely: {
        name: "Stokely",
        menuUrl:
          "https://dining.utk.edu/vendor/stokely-dining-hall/",
      },
    };

    if (liveDiningHalls[hallId]) {
      const hall = liveDiningHalls[hallId];

      const liveMenu = await scrapeMenu(hall.menuUrl);

      return res.json({
        id: hallId,
        name: hall.name,
        meal: currentMeal,
        items: liveMenu[currentMeal] || [],
      });
    }

    const menu = getMenu(hallId);

    if (!menu) {
      return res.status(404).json({
        error: "Unknown dining hall",
      });
    }

    res.json({
      id: menu.id,
      name: menu.name,
      meal: currentMeal,
      items: menu.meals[currentMeal] || [],
    });
  } catch (error) {
    console.error("CURRENT DINING MENU ERROR:", error);

    res.status(500).json({
      error: "Failed to retrieve current dining hall menu",
      details: error.message,
    });
  }
});

// Full breakfast/lunch/dinner menu for one dining hall
app.get("/api/menus/:hallId", (req, res) => {
  const menu = getMenu(req.params.hallId);

  if (!menu) {
    return res.status(404).json({
      error: "Unknown dining hall",
    });
  }

  res.json(menu);
});

// Existing app routes
app.use("/api", authRoutes);
app.use("/api", crowdRoutes);
app.use("/api", reviewRoutes);
app.use("/api", communityRoutes);

// Scraped retail menu route
app.get("/api/menu", async (req, res) => {
  try {
    const menuUrl = req.query.url;

    if (!menuUrl) {
      return res.status(400).json({
        error: "Menu URL is required",
      });
    }

    const menu = await scrapeMenu(menuUrl);

    res.json(menu);
  } catch (error) {
    console.error("MENU SCRAPER ERROR:", error);

    res.status(500).json({
      error: "Failed to retrieve menu",
      details: error.message,
    });
  }
});

app.listen(4000, () => {
  console.log("Backend running on port 4000");
});