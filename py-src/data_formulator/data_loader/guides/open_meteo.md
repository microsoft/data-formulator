Import historical daily and hourly weather data from the public [Open-Meteo Archive API](https://open-meteo.com/en/docs/historical-weather-api). No API key is required for non-commercial use.

### Required parameters
- **Latitude / Longitude**: Decimal coordinates for the target location (e.g., `47.6062`, `-122.3321` for Seattle).
- **Start Date / End Date**: ISO dates (`YYYY-MM-DD`, starting from `1940-01-01`).

### Optional settings
- **Timezone**: IANA timezone name (e.g., `America/Los_Angeles`, `UTC`) or `auto`.
- **Daily / Hourly Variables**: Comma-separated Open-Meteo archive variables.
- **Units**: `temperature_unit` (`celsius` / `fahrenheit`), `wind_speed_unit` (`kmh` / `ms` / `mph` / `kn`), `precipitation_unit` (`mm` / `inch`).
