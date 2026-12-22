-- Actions et ETF tokenisés repérés dans le suivi du 02/12/2026, que ni les
-- catégories des bourses ni les noms CoinGecko n'avaient écartés. Les règles
-- automatiques couvrent désormais aussi les tickers finissant par STOCK et les
-- noms CoinMarketCap ou CoinGecko d'actions (« Inc », « Corp », « ETF »…).
INSERT INTO __DB__.cex_exclus (base, raison) VALUES
    ('AMDL', 'ETF levier AMD'), ('IGV', 'ETF iShares logiciels'),
    ('ARTYSTOCK', 'action tokenisée'), ('SNDQ', 'action tokenisée'),
    ('ANDD', 'action ou ETF tokenisé'), ('TTWOB', 'action Binance bStocks');
