# Panorama TV (Samsung TV)

Arabic translation of game subtitles on your Samsung TV. Works with the **Panorama Video** iPhone app by Romman.

![TV app](docs/screenshot.png)

## What it does
- Shows the HDMI input (your game console) full screen inside the app.
- Draws the Arabic line and the current mission, sent by the iPhone app, just above the game's own English subtitles (never over them).
- Pairing: scan the QR code on the TV with the iPhone app (phone and TV on the same Wi-Fi).
- The remote's Back button opens a menu: picture source, text size, subtitle position, test line, exit.

## Install
Install it with [Apps2Samsung](https://github.com/Apps2Samsung/Apps2Samsung) (Developer Mode on the TV, sign in with your Samsung account). Samsung TVs from 2017 (Tizen 3.0+).

## Privileges
- `http://tizen.org/privilege/tv.window` (public): shows the HDMI input inside the app.
- `tv.audio`, `tv.inputdevice` (remote keys), `internet`, `network.public`.

## Network
- Only the iPhone on the same Wi-Fi: the TV connects to the phone's WebSocket on port 47812 and sends a pairing code.
- No other servers, no analytics, no self-update.

## Build
`python3 build.py` makes `dist/panorama-tv-samsung.wgt` (unsigned) from `src/` and prints its SHA-256. The build is reproducible: same source, same bytes as the release file.

## Version
The version is in `src/config.xml` (`version="1.0.4"`). Package ID `RommanTvAr`, app ID `RommanTvAr.TVSubtitles`.

## License
Copyright © Romman Apps. The source is in `src/` so anyone can check what the app does and rebuild it. Romman Apps allows Apps2Samsung, TV-Store and similar app catalogues to redistribute the unmodified release `.wgt` from this repository.
