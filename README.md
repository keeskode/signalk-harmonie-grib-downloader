# signalk-harmonie-grib-downloader

Signal K plugin that downloads the newest HARMONIE (KNMI) GRIB file, converts it from GRIB1 to GRIB2 and makes it available to:

- the Signal K Weather API, as `signalk-grib-weather-provider:harmonie-knmi`
- Weather Router Plus, as regional wind (listed as `arome-002`)

## Requirements

Node.js 24 or newer for GRIB Weather Provider. Install and enable **Forecast Dataset Provider** and **GRIB Weather Provider**.

## Settings

| Setting | Default |
|---|---|
| GRIB folder for Weather Router Plus | `~/.signalk/gribs` |
| URL pattern (`{date}`, `{hour}`) | the author's HARMONIE file server |
| Check every (minutes) | 10 |
| Search back (hours) | 24 |

## Limitations

Only the converted HARMONIE files with GRIB table 253 are supported. Rain rate is stored as the amount over the preceding hour, so it is an estimate. Not for use as the only source for navigation decisions.

## Data

Forecast data: HARMONIE-AROME by KNMI (Royal Netherlands Meteorological Institute). Check the KNMI Data Platform for the licence terms.
