# SpeedDash

A fast, customizable Firefox **Manifest V3** new tab extension with a bookmarks-backed speed dial, live weather with a 7-day forecast tooltip, and a resizable RSS/Atom feeds sidebar.

## Screenshots

### Speed Dial & RSS Sidebar
![SpeedDash New Tab](screenshots/home.png)

### Weather 7-Day Forecast & Details Tooltip
![SpeedDash Weather Tooltip](screenshots/weather-tooltip.png)

### Settings
![SpeedDash Settings](screenshots/settings.png)

## Features

- **Bookmarks-Backed Speed Dial**
  - Automatically syncs with your **Speed Dials** bookmark folder (or any bookmark folder selected in Settings).
  - Supports nested folders with breadcrumb navigation and item counts.
  - Drag and drop tiles to reorder bookmarks directly.
  - Customize tiles with uploaded images or image URLs (stored locally in IndexedDB as WebP), with automatic favicons and color-gradient fallbacks.

- **Weather Top Bar & Forecast Tooltip**
  - Powered by Open-Meteo with city search and geolocation support, plus `°C` / `°F` units.
  - Hover or click the weather bar to open an interactive forecast card with:
    - Current temperature, condition, and wind speed + direction arrow
    - **7 Days** tab with daily icons, precipitation probability, and high/low temperatures
    - **Details** tab with feels-like temperature, humidity, wind, pressure, cloud cover, UV index, and sunrise/sunset times

- **Resizable RSS & Atom Feeds Sidebar**
  - Toggleable sidebar with a draggable resizer.
  - Automatic RSS/Atom feed discovery from website URLs.
  - Feed filter dropdown, read/unread tracking, mark-all-read, lazy scrolling, and background refreshes every 15 minutes.

- **Notes Sidebar**
  - Toggleable left sidebar with up to 5 plain-text notes, saved locally as you type.

- **Themes & Customization**
  - **Light**, **Dark**, and **Match system** themes.
  - Includes a default background image, or customize with your own background image, solid color, and dim overlay slider.
  - Configurable dial columns and maximum tile width.

## Installation (Temporary / Development)

1. Clone or download this repository.
2. Open Firefox and navigate to `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and select `manifest.json` from the project directory.

## Privacy

SpeedDash does not collect or transmit any analytics or personal telemetry (`data_collection_permissions: ["none"]`). Bookmarks, feed subscriptions, cached images, and settings are stored locally in your browser.
