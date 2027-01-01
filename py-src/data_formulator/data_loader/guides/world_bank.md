**Example**

countries: `CHN,USA,IND` · start_year: `2000` · end_year: `2023`

**Coverage**

No API key is required. Enter up to 30 three-letter World Bank economy codes separated by commas. The default is `CHN,USA,IND`. Use `WLD` for the global aggregate.

Years can range from 1960 to the current year. The default is 2000 through the current year, inclusive.

**Data**

The World Bank publishes these [World Development Indicators](https://databank.worldbank.org/source/world-development-indicators) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). The table `world_development_indicators` reports three indicators by economy (`country`, `country_code`) and `year`. Missing values remain `null`.

- `gdp_usd` — [GDP in current US dollars](https://data.worldbank.org/indicator/NY.GDP.MKTP.CD). National statistical agencies, central banks, OECD national accounts and World Bank staff estimates.
- `inflation_pct` — [Annual change in consumer prices (%)](https://data.worldbank.org/indicator/FP.CPI.TOTL.ZG). IMF, International Financial Statistics.
- `exports_pct_gdp` — [Exports of goods and services (% of GDP)](https://data.worldbank.org/indicator/NE.EXP.GNFS.ZS). National statistical agencies, central banks and World Bank staff estimates.

**Try asking**

Compare exports of goods and services as a percentage of GDP from 2000 to 2023. Draw one line each for China, the United States and India.
