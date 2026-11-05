-- Relevé des tokens récemment ajoutés par CoinMarketCap (`npm run listings`,
-- source cmc). CoinMarketCap référence souvent un token plusieurs heures ou
-- jours avant CoinGecko (KOR, novembre 2026). Une ligne par token, remplacée à
-- chaque relevé : volume et capitalisation sont ceux du dernier passage.
CREATE TABLE IF NOT EXISTS __DB__.cmc_tokens
(
    id          UInt64,
    symbole     String,
    nom         String,
    chaine      String,
    contrat     String,
    ajoute_le   DateTime,
    vu_le       DateTime,
    volume      Float64,
    mcap        Float64,
    -- présent dès le premier relevé : jamais un ajout
    initiale    UInt8,
    maj         DateTime DEFAULT now()
)
ENGINE = ReplacingMergeTree(maj)
ORDER BY id;
