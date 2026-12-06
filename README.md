# SledNav

Offline snowmobile trail maps for your phone. Import your club, park or forest trail map (GeoPDF,
GeoTIFF or KMZ) and SledNav shows where you are on it with no cell signal. It also tracks your ride
and fuel, gets you back to where you unloaded your sled, and puts your exact location on screen in an emergency.

**Live app:** https://turbo420.github.io/slednav/. Open it in Safari on iPhone and choose
Share → Add to Home Screen.

## Riding features

- **Glove-friendly**: large buttons and toolbar, plus a **touch lock** (🔓) for pockets and bumped
  gloves. Hold to unlock; SOS stays reachable while locked.
- **Display themes**: Day, **Bright sun** (high contrast for snow glare) and **Night** (dark,
  dimmed map that saves battery).
- **Ride dashboard**: speed, ride distance, ride time, heading and elevation. Stopping a ride shows
  distance, total and moving time, average and top speed. A finished ride is saved but taken off the map;
  Pins & rides → **Show** puts it back and zooms to it (**Hide** takes it off again).
- **Fuel range**: set your full-tank range in Settings. SledNav counts distance since your last
  fill-up and warns you when the fuel left gets close to the distance back to your truck spot (or ride
  start). It allows 30% for winding trails plus a 15% reserve. Tap the fuel bar when you fill up.
- **Truck spot**: one tap on **Truck** at the trailhead saves where you parked the truck and trailer. It shows on every
  map as an orange truck badge, and tapping Truck again offers **Navigate back**.
- **You-are-here sled**: your position shows as a blue top-down snowmobile that turns to point the way
  you're riding, or the way the phone faces when you're stopped (tap ◎ to turn on the compass). Prefer the classic blue dot? Settings → My location marker.
- **Navigate to any pin**: a big arrow, distance and bearing. The arrow follows your direction of
  travel when moving, or the phone's compass when stopped.
- **Meet-up pins** (👥 Meet-up in the toolbar, or 👥 on the library screen): share your location, the
  crosshair spot or any pin by text. Friends tap the link and the spot opens in SledNav as a purple
  pin on every map, ready to **Navigate**. There's no server: the spot travels in the link's
  `#pin=` fragment, which browsers never send to a server. On iPhone a tapped link opens in Safari, so
  use **Copy** there, then **Paste from a friend** in the home-screen app. Plain `lat, lon` text
  pastes too.
- **Backup and restore** (library screen, or More → Backup): saves every map, pin, ride,
  setting, Truck spot and meet-up into one `SledNav-backup-YYYY-MM-DD.zip`. On iPhone, Save opens the
  share sheet, so choose **Save to Files** (iCloud Drive) or AirDrop or email it. **Restore** either
  **merges** (adds missing maps and meet-ups and keeps this phone's settings) or **replaces all**. The
  library shows when you last backed up (below the maps) and highlights the reminder when maps, pins or rides have changed since,
  or after 14 days. SledNav also asks the phone to protect its storage from being cleared when space runs low.
- **SOS screen**: large latitude/longitude, degrees-minutes-seconds and the **USNG/MGRS** grid
  reference that search and rescue uses, plus accuracy, elevation and the direction to your truck spot.
  Buttons: **Call 911**, **Text my location** to your emergency contact (a text can get through on
  one bar when calls can't), and **Copy coordinates**.
- **Low battery warning** where the browser reports the battery level. iPhone Safari doesn't.

## Map features

- **Basemap** (main screen → Open basemap): a world map in Topo, Street or Satellite that works like a trail map:
  the same dashboard (speed, ride, time, heading, elevation), Ride recording, Pin, Truck, Meet-up, Measure, lock,
  SOS and Settings. It starts centred on you. Its pins and rides are kept with the basemap and included in backups.
  Settings can also outline each of your trail maps on it (tap one to open it; a ride in progress carries over).
  Areas you've looked at with signal are kept on the phone and still show with no signal.
- **Automatic map switching** (Settings): ride off the edge of one map and SledNav opens the imported map that covers
  where you are, keeping your ride recording and zoom.

- **Map library**, stored on the device: works completely offline once imported.
- **GeoPDF** (ISO 32000 `/VP` → `/Measure /GEO`), auto-georeferenced.
- **GeoTIFF**: lat/lon, Web Mercator and UTM (WGS84/NAD83/NAD27) offline; other EPSG codes looked up
  once from epsg.io.
- **KMZ overlays**, including rotated overlays and tiled ones such as Garmin Custom Maps, which are
  stitched together.
- **Calibrate against a real map** for any other PDF or image (More → Calibrate). The screen splits: your
  trail map on top, a real street / topo / satellite map below with place search. Tap a spot on one, then the same
  spot on the other; 3 or more spread-out points line it up. After 3 points, tapping your map jumps the real map to
  where it thinks that spot is. From 5 points it checks them against each other and highlights one that's off,
  so you can remove it (✕) and redo it. Needs signal while calibrating (everything stays on the phone, nothing is uploaded);
  with no signal, tap ⌨ Type to enter coordinates instead. Real maps: © OpenStreetMap contributors, OpenTopoMap, Esri.
- **Pins, rides, measure** (distance and area), **import KML/KMZ/GPX trails**. Each imported file is one row in Pins & rides, with **Hide** and **Remove** for the whole file.
- **Export** (More → Export): a calibrated map exports as a **GeoPDF** or **GeoTIFF** (WGS 84), the standard
  GPS-ready map files that open lined up in Avenza Maps, Gaia, QGIS, ArcGIS and SledNav on another phone. It also
  exports as one **KMZ** (map picture, its position and its pins and rides) for Google Earth. Any map also exports
  as a **whole map picture** (full-size JPG, with your pins, rides and truck spot drawn on it) to view or print.
  Pins and rides on their own export as **GPX** or **KML**.

## Run locally

```powershell
python -m http.server 8080
```

Open http://localhost:8080. Sample data:

```powershell
python tools\make_sample_geopdf.py samples\sample-geo.pdf
python tools\make_samples.py samples
```

## Publish

GitHub Pages serves the `main` branch. To publish changes:

```powershell
git add -A; git commit -m "Describe the change"; git push
```

## iPhone notes and limits

- Rides only record while SledNav is open on screen. iOS pauses web apps when the phone locks.
  Use the touch lock instead of the power button. A native app wrapper would lift this limit.
- Compass navigation asks for motion permission the first time you tap Navigate.
- A multi-page PDF asks which pages to import; each page becomes its own map. Large maps are reduced to 4096 px.
- The map transform is a best-fit affine, which is accurate for trail-system-sized maps.

## Planned next

Off-trail warnings against imported trail lines, no-go zones (private land, closed areas, thin
ice), a check-in timer, backtrack, and ride history.
