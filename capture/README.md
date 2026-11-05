# Capture Pump.fun — Phase 1 du plan d'exécution

Capture en continu du programme Pump.fun (`6EF8rre…`) via **Triton Yellowstone gRPC** vers **ClickHouse** : créations, trades, complétions de courbe, flux de slots, transactions brutes rejouables, et monitoring de trous.

## Prérequis

- Node.js ≥ 20
- Un endpoint Triton (Yellowstone gRPC) + x-token
- ClickHouse accessible (local ou VPS — même région que l'endpoint Triton)

## Mise en route

```bash
cd capture
npm install
cp .env.example .env      # renseigner GRPC_ENDPOINT, GRPC_X_TOKEN, CLICKHOUSE_*
npm run migrate           # crée la base et les tables (idempotent)
npm run dev               # démarre la capture (ou: npm run build && npm start)
```

En production : lancer sous systemd/pm2 avec redémarrage automatique. Le process gère déjà la reconnexion gRPC (backoff exponentiel) et le flush propre sur SIGINT/SIGTERM.

## Ce qui est capturé

| Table | Contenu |
|---|---|
| `creations` | Événements `CreateEvent` : mint, bonding curve, créateur, nom/symbole/URI |
| `trades` | Événements `TradeEvent` : wallet, sens, montants, **réserves virtuelles et réelles après trade**, prix spot calculé |
| `completions` | Événements `CompleteEvent` (graduation) |
| `slots` | Flux de slots — l'horloge on-chain, référence de temps de toute la recherche |
| `raw_transactions` | Payload complet normalisé (bytes en base64, ZSTD) — **rejouable** si le décodeur évolue |
| `capture_gaps` | Trous de slots détectés, à réconcilier par RPC en phase 2 |
| `tx_costs` | Contexte d'exécution par transaction : frais, unités de calcul, priority fee, tip Jito, échec et code d'erreur décodé — le **modèle de coûts** mesuré sur le marché réel |
| `sol_transfers` | Transferts SOL des instructions System (transactions réussies uniquement) — socle du **graphe de financement** : bundles, wallets snipers financés, tips |

### Ce que `tx_costs` permet de mesurer

On ne peut pas retrancher des coûts qu'on n'a jamais observés. Cette table donne, sur le marché réel : la distribution des priority fees payées par les autres, les tips Jito du moment (~1 % des transactions en portent un), et le taux d'échec par instruction.

Deux résultats à connaître avant de lire les chiffres, tous deux liés au filtre `accountInclude` qui matche la *référence* au compte du programme, pas son invocation :

- **~35 % du flux capturé n'invoque jamais Pump.fun** (`invoked_pump = 0`) — des bots tiers qui référencent le compte. Ils ne sont pas stockés par défaut (`CAPTURE_COSTS_FOREIGN=0`), seulement comptés dans `foreign_per_s`.
- **~94 % des transactions capturées échouent**, mais c'est trompeur : l'écrasante majorité sont ces mêmes bots tiers qui ratent leurs propres gardes. Les vraies instructions Pump.fun échouent à **6–11 %** (`Buy` 8,1 %, `Sell` 6,4 %) — c'est ça, le coût de la course au slippage.

Les transactions échouées paient leurs frais (elles restent dans `tx_costs`) mais ne déplacent aucun lamport : leurs transferts sont donc exclus de `sol_transfers`, sans quoi le graphe de financement contiendrait des arêtes qui n'ont jamais existé.

Le décodage lit les événements Anchor via **event-CPI** (inner instructions du programme), avec repli sur les logs `Program data:` — les logs seuls sont tronqués sous charge. Les discriminators sont calculés à l'exécution (`sha256("event:<Nom>")[0..8]`), pas codés en dur. Les versions du programme qui ajoutent des champs en fin d'événement (creator, fees…) sont tolérées : le préfixe stable est parsé, le reste ignoré.

## Monitoring

Une ligne JSON de santé est émise toutes les 30 s :

```json
{"t":"…","slot":…,"tx_per_s":"…","trades_per_s":"…","creates_per_s":"…",
 "gaps_total":0,"reconnects_total":0,"decode_miss_total":0,
 "lag_ms_p50":…,"lag_ms_p99":…,"sink_buffered":0,"sink_dropped":0,"sink_insert_errors":0}
```

À surveiller : `gaps_total` (trous de flux), `decode_miss_total` (tx du programme dont **aucun** événement n'a été reconnu — si ça monte, le format a changé : corriger le décodeur puis **re-décoder depuis `raw_transactions`**), `sink_dropped` (pertes par saturation du tampon, jamais silencieuses), `lag_ms_p99`.

`other_per_s` compte les événements auxiliaires du programme (collecte de frais créateur, extensions de comptes, migration PumpSwap, incentives de volume…) : reconnus et comptés, non stockés en tables dédiées — leur contenu complet reste dans `raw_transactions` si une étude en a besoin plus tard. `lag_ms` à ~0 est normal en commitment `processed` (les transactions arrivent avant le marqueur de slot).

## Vérifier la Definition of Done de la phase 1

48 h de capture continue, puis :

```sql
-- Débit par minute (doit être continu, sans trous de plusieurs minutes)
SELECT toStartOfMinute(received_at) AS m, count() AS trades
FROM pumpfun.trades WHERE received_at > now() - INTERVAL 1 HOUR
GROUP BY m ORDER BY m;

-- Trous détectés
SELECT count() AS gaps, sum(to_slot - from_slot + 1) AS slots_manques
FROM pumpfun.capture_gaps WHERE detected_at > now() - INTERVAL 48 HOUR;

-- Créations vs complétions (taux de graduation observé)
SELECT
  (SELECT count() FROM pumpfun.creations WHERE received_at > now() - INTERVAL 24 HOUR) AS creations_24h,
  (SELECT count() FROM pumpfun.completions WHERE received_at > now() - INTERVAL 24 HOUR) AS graduations_24h;

-- Spot-check : comparer 10 signatures récentes avec un explorateur
SELECT signature, slot, mint, is_buy, sol_amount / 1e9 AS sol
FROM pumpfun.trades ORDER BY received_at DESC LIMIT 10;
```

Critères : zéro gap non expliqué, < 0,1 % d'écart sur l'échantillon réconcilié, `lag_ms_p99` stable, `decode_miss_total` proche de zéro (les instructions du programme qui n'émettent pas d'événement — création de comptes, etc. — peuvent en produire un peu : vérifier la nature des tx concernées via `raw_transactions` avant de s'alarmer).

## Phase 2 — Labellisation des issues et réconciliation

### `npm run labels` — la matrice de recherche

Produit, pour chaque token créé un jour J (par défaut **J-4**, pour que les 72 h de vie + horizons soient clos) :

- **`token_summary`** (1 ligne/token) : volumes, prix max et multiple, durée de vie, graduation, comportement du dev (achats, ventes, `dev_sold_fraction`, `rug_dev_dump`), snipe au slot de création (`snipe_slot0_share`, `snipe_slot0_buyers`).
- **`token_minute`** (1 ligne/token/minute, 72 h max) : prix carry-forward, flux par minute (achats/ventes, acheteurs/vendeurs uniques, net flow, remplissage de courbe) et **rendements forward** `fwd_ret_{1,5,15,60,240}m` + `fwd_max_ret_{5,15,60,240}m` — la matrice token × temps × horizon des études d'événement.

```bash
npm run labels                        # labellise J-4
npm run labels -- --day 2026-08-10    # un jour précis
npm run labels -- --from 2026-08-05 --to 2026-08-12   # une plage
```

Relançable sans risque : la partition du jour est remplacée (idempotent). En cron quotidien :
`15 6 * * * cd /opt/pumpfun/LOL/capture && npm run labels >> labels.log 2>&1`

Conventions à connaître pour les études : prix **carry-forward** (un token mort reste à son dernier prix → les `fwd_*` post-mortem valent ~0 ; l'illiquidité réelle se traite dans le modèle de coûts) ; le « dev » est le wallet `user` du Create ; `rug_dev_dump` = dev qui revend ≥ 80 % de ses tokens avec première vente < 24 h (les ventes via wallets tiers relèvent des clusters, phase 3).

Exemple d'étude en une requête (espérance inconditionnelle à 30 min de vie, l'étude n°1 du plan) :

```sql
SELECT quantile(0.5)(fwd_max_ret_60m) AS mediane_max_60m,
       avg(fwd_ret_60m) AS moyenne_60m, count() AS n
FROM pumpfun.token_minute WHERE minute_idx = 30;
```

### `npm run reconcile` — reboucher les trous

Nécessite `RPC_URL` dans `.env` (l'endpoint HTTP du plan Triton convient — la latence est sans importance ici).

```bash
npm run reconcile                     # rejoue les trous de capture_gaps via getBlock (finalized)
npm run reconcile -- --limit-slots 2000   # borne le budget RPC du run
npm run reconcile -- --verify 200     # DoD : échantillonne 200 slots capturés et mesure le taux de tx manquantes
```

Les transactions récupérées passent par le **même décodeur** que la capture et sont insérées dans les mêmes tables avec `source='rpc_backfill'` (dédoublonnage par signature au préalable). Chaque trou traité est journalisé dans `gap_backfills` ; les trous > 3000 slots (panne longue) sont signalés pour traitement séparé. Le backfill historique pré-capture (Bitquery) reste optionnel et sera outillé si besoin — si la capture tourne dès maintenant, il n'est pas nécessaire.

## Le minimum affichable

**Tout résultat comporte la MOYENNE et le NOMBRE DE TOKENS.** Sans exception, sans
qu'il faille les demander. Un chiffre présenté sans ces deux-là n'est pas un
résultat, c'est une impression.

| Colonne | Pourquoi |
|---|---|
| **Moyenne** | c'est elle qui paie : 100 trades rapportent `100 × (moyenne − 1)`. La médiane n'apparaît nulle part dans ce calcul |
| **Tokens** | c'est l'effectif réel. Un token produit 2 à 3 signaux non indépendants ; compter les signaux surestime la précision de 50 % |

Le reste — médiane, moyenne tronquée, taux de gagnants, signaux — vient en
complément. Les règles 4 et 6 ci-dessous en donnent le détail et l'origine.

## Sept règles non négociables pour toute étude

Ces règles sont issues d'enquêtes qui ont coûté plusieurs heures et failli
invalider à tort quatre études. Elles ne sont pas des préférences de style.

### 1. `k = v_sol × v_tok` n'est PAS un invariant

La bonding curve de Pump.fun est **dynamique** : le produit des réserves
virtuelles dérive au cours de la vie d'un token (très probablement parce que les
frais créateur sont prélevés sur les réserves). Mesuré sur le flux réel : `k` est
constant pour 70 % des tokens seulement, et varie de plus de 100 % au sein d'un
même token dans 29 % des cas.

**Conséquence** : ne jamais reconstruire un prix ou une réserve à partir d'une
constante de courbe. Toujours lire les champs de l'événement. Le prix correct est
`virtual_sol_reserves / virtual_token_reserves` — vérifié contre le prix
réellement exécuté (`sol_amount / token_amount`) sur 338 000 trades, ratio
**1,0000**.

Corollaire : un trade dont `k` s'écarte de 3,219e10 n'est **pas** corrompu. La
capture est fidèle à la source — vérifié en récupérant des transactions
directement par RPC et en les décodant indépendamment du pipeline.

### 2. Exclure les graduations instantanées

Il existe **deux mécanismes de graduation** distincts, mesurés sur les réserves
réelles au moment exact de la complétion :

| Seuil | Part des graduations |
|---|---|
| 85,0054 SOL (remplissage de courbe) | **72,8 %** |
| 0 à 1 SOL (migration sans accumulation) | **27,2 %** |

Les secondes ne sont pas tradables : il n'y a aucun remplissage à anticiper.
Toute étude sur la graduation doit les écarter **explicitement**
(`real_sol_reserves < 5e9` au moment de la complétion), et non par effet de bord
d'un seuil d'entrée.

### 3. Un stop se mesure à son fill réel, jamais à son niveau théorique

Modéliser « stop à −20 % » par « sortie à 0,80 » est faux, et l'écart n'est pas
un détail : mesuré sur le flux, viser −20 % donne un fill médian à **−26,4 %**
avec une seconde de réaction. Deux causes qui se cumulent :

- le franchissement du seuil se fait **par** une vente, qui a déjà creusé le prix
  — au moment du déclenchement on est déjà à −22,3 %, pas à −20 % ;
- le prix continue de tomber pendant la réaction (−27,8 % à 3 s, −29,2 % à 10 s).

S'y ajoute un effet mécanique de courbe : le prix ayant chuté, les réserves
virtuelles ont baissé, donc **l'impact à la vente est plus lourd qu'à l'achat**
(réserves ≈ `v_entrée × √(p_stop / p_entrée)`).

**Conséquence** : toute stratégie dont le stop se déclenche souvent est
entièrement déterminée par la qualité de ce stop. Le mesurer au niveau théorique
a fait conclure à un edge de +4,7 % là où le fill réel donne −1,8 %. Mesurer le
fill dès la première version, jamais après coup.

### 4. Jamais une médiane sans la moyenne

Toute performance se rapporte avec **médiane ET moyenne**, dans le même tableau,
sans qu'il faille les demander. Y ajouter la moyenne tronquée dès qu'une queue
existe — c'est-à-dire toujours, sur ce marché.

La raison n'est pas cosmétique. Les deux mesurent des choses différentes et se
contredisent régulièrement ici :

| Cas réel | Médiane | Moyenne | Lecture |
|---|---|---|---|
| Étude 15 | 1,0184 | 2,804 | la queue porte tout |
| Baseline du marché | 0,994 | 723,755 | la moyenne ne converge pas |
| Filtre de surplomb, groupe écarté | 1,0528 | 0,961 | **gagne souvent, perd tout** |

Le troisième cas est le piège : une médiane de 1,0528 et 80 % de gagnants sur une
population dont la moyenne est 0,961. **Une médiane seule aurait fait retenir
exactement la population qu'il fallait écarter.**

Cette règle a dû être demandée deux fois avant d'être gravée. Elle est un garde-fou
contre un biais de présentation, pas contre une erreur de calcul : les deux
chiffres étaient calculés, seul le plus flatteur était rapporté.

### 5. Le preneur paie le gap dans les deux sens

Mesuré sur le flux, avec une seconde de latence :

| | Fill obtenu |
|---|---|
| Vendre un stop à −20 % | 0,5697 × le niveau visé |
| Acheter une chute de −80 % | 1,0888 × le niveau visé |

À la vente le prix a déjà fui vers le bas, à l'achat il a déjà rebondi vers le
haut. **Le déclencheur qu'on observe n'est jamais le prix qu'on obtient.**

**Conséquence** : ne jamais concevoir une stratégie qui réagit à un prix affiché.
La volatilité intra-minute de ces tokens est réelle et énorme, mais elle
appartient à qui est dans le même bloc. Ne concevoir que des règles qui décident
sur un état antérieur et acceptent le prix courant.

### 6. Toujours afficher le nombre de tokens à côté du nombre de signaux

Un token produit 2 à 3 signaux, et **ils ne sont pas indépendants** : mêmes
détenteurs, même dynamique, quelques dizaines de minutes d'écart. Si le token se
fait ruguer, tous ses signaux tombent ensemble.

Écrire « n = 419 » quand il y a 184 tokens **surestime la précision d'environ
50 %** (racine de 2,28). Ce qui a été mesuré à cause de cette omission :

| Résultat annoncé | Signaux | Tokens réels |
|---|---|---|
| Quintile 4 de liquidité, seule moyenne > 1 de l'enquête | 95 | **32** |
| Filtre combiné, « meilleur résultat ex ante » | 119 | **34** |
| Cassure du plus haut 4 h, moyenne 1,19 | 948 | 240, dont **3 portant 127 % du gain** |

**Conséquence** : tout tableau de résultats affiche `signaux` ET `tokens`. Et tout
seuil d'échantillon minimal se compte en tokens distincts, jamais en signaux.

### 7. Bucketer sur `event_timestamp`, jamais sur `received_at`

`received_at` est l'heure où **le capteur** a reçu la transaction. Elle retarde sur
l'heure de la chaîne d'un backlog qui gonfle et se résorbe :

| Heure (11 août) | Retard médian | p99 |
|---|---|---|
| 00:00 | 7,02 min | 8,77 |
| 01:00 | 12,82 min | 16,40 |
| 02:00 | 15,27 min | 16,47 |
| 03:00 | 2,77 min | 4,15 |
| 05:00 | 0,02 min | 6,43 |

Ce n'est pas un décalage constant qu'on pourrait soustraire. Toute bougie, toute
fenêtre glissante, toute mesure de latence bucketée sur `received_at` est fausse
d'un montant variable.

**Coût de l'omission** : une heure passée à chercher un décalage de fuseau horaire
pour expliquer qu'une bougie utilisateur à 01:05 correspondait à « 01:16 » dans
nos tables. La colonne `event_timestamp`, émise par le programme lui-même, était
dans la table depuis le premier jour.

**Conséquence** : `toDateTime(event_timestamp)` partout. `received_at` ne sert qu'à
diagnostiquer le capteur.

### 8. `price_sol` est incohérent avec le prix d'exécution — à trancher par RPC

Rapport `(quote_amount/base_amount) / price_sol`, mesuré :

| | Achats | Ventes |
|---|---|---|
| Tous pools SOL | 1,0282 | **1,0819** |

Le prix d'exécution est au-dessus du prix des réserves **des deux côtés**. Sur un
produit constant, une vente doit s'exécuter *sous* le spot. L'un des deux champs
est mal décodé — réserves post-trade au lieu de pré-trade, ou `base_amount` brut
d'une taxe de transfert.

**À trancher par lecture RPC d'une transaction, pas par préférence.** Tant que ce
n'est pas fait : les rapports de prix d'un même pool restent utilisables *si* le
biais est constant, ce qui n'est pas acquis (p10-p90 de 1,12 à 1,32 sur un pool
testé).

## Phase 3 — bases propriétaires

### `npm run pools` — identité des pools PumpSwap

Renseigne `pumpswap_pools` en lisant les comptes Pool par RPC : `base_mint`
(offset 43), `quote_mint` (75), `coin_creator` (211), après les 8 octets de
discriminator Anchor. Relançable sans risque — seuls les pools absents de la
table sont demandés, les plus actifs d'abord. Planifié toutes les heures par
`pumpfun-pools.timer`.

**Sans cette table, rien ne distingue un pool libellé en SOL d'un autre.** Sur
31 857 pools, 7 275 ne sont pas en SOL, répartis sur 6 057 quotes distincts.
Leurs réserves lues comme des SOL donnaient des « 54 millions », et un pool dont
le côté base est vidé voit son prix exploser sans qu'on puisse rien y vendre.
Toujours joindre sur `est_sol = 1` dans une étude de prix ou de réserves.

### `npm run listings` — lancements et premiers perps sur les bourses centralisées

Relève chaque heure (`pumpfun-listings.timer`) les paires spot **et** les contrats
perpétuels de Binance, Coinbase, OKX, Bybit, Hyperliquid, KuCoin, Gate et MEXC,
soit seize sources. Le rang 1 regroupe le spot et les perps de Binance, Coinbase,
OKX et Bybit, plus les perps Hyperliquid ; le rang 2, KuCoin, Gate, MEXC et le spot
Hyperliquid, ouvert à tout déployeur qui remporte l'enchère. Une paire jamais vue est une cotation. Le rapport n'en retient que
deux événements :

| Événement | Règle | Signalé |
|---|---|---|
| **Lancement** | ticker jamais coté nulle part, ni en spot ni en perp | oui, marqué *par perp* s'il démarre en perp, et *pré-marché* le cas échéant |
| **Premier perp** | premier contrat perpétuel d'un ticker déjà coté en spot | oui |
| Nouvelle paire ou nouveau perp d'un ticker déjà coté | | **jamais** |

```bash
npm run listings -- --essai       # lit les quinze sources, n'écrit rien : à lancer en premier
npm run listings                  # un relevé dans cex_paires
npm run listings -- --rapport 15  # événements par jour sur 15 jours, et leur liste
```

**À savoir avant de lire un chiffre :**

- **Le premier relevé est une référence.** Ce qu'il voit sans date déclarée par la
  bourse est réputé ancien. C'est volontairement conservateur : un vrai lancement
  des jours précédents peut être manqué, un token ancien n'est jamais signalé.
- **Les dates déclarées donnent un historique dès le premier jour** : OKX
  (`listTime`), Gate (`buy_start`, `create_time`), et pour les perps Binance
  (`onboardDate`), Bybit (`launchTime`) et KuCoin (`firstOpenDate`). Coinbase,
  le spot Binance, Bybit et KuCoin n'en publient pas : leurs cotations sont datées
  par le relevé, à l'heure près.
- **La jointure se fait par ticker, multiplicateurs retirés** (1000PEPE, SHIB1000,
  1MBABYDOGE, kPEPE → PEPE, SHIB, BABYDOGE, PEPE ; XBT → BTC). Deux tokens différents peuvent
  porter le même ticker, et un renommage passe pour un lancement.
- **Les actions, ETF et matières premières sont exclus** grâce au champ de catégorie
  de chaque bourse : OKX `instCategory`, Bybit `symbolType`, KuCoin `assetClass` et
  `market`, Gate `contract_type` et le nom xStock ou Ondo en spot, Binance
  `underlyingType`. Binance spot, MEXC spot et Hyperliquid n'en publient pas.
- **Le pré-marché est détecté sur OKX, Bybit, Gate et MEXC**, seules API qui le
  déclarent.
- **« Jamais vu sur les huit » ne veut pas dire « nouveau projet »** : un token qui
  tourne depuis des mois sur un DEX est un lancement le jour où il arrive sur MEXC.
  À l'inverse, un ticker déjà pris par un token sans rapport, sur MEXC ou sur le spot
  Hyperliquid, masque le vrai lancement d'un projet qui porte le même nom.
- **MEXC et Hyperliquid ne publient aucune date de cotation** : elles sont datées
  par le relevé. Seul le dex principal d'Hyperliquid est relevé, pas les perps HIP-3.
- **Un relevé refusé n'est pas une absence de cotation.** Plus de 20 % de paires
  nouvelles d'un coup sur une source signale un changement de format : le relevé
  est refusé et journalisé dans `cex_releves`. Le rapport affiche les relevés
  réussis et échoués par source.

#### Annonces, alertes, pré-marché et tokenomics

- **Annonces de listing** de Binance, OKX et Bybit, lues chaque heure par leurs API
  publiques : elles précèdent souvent l'ouverture de plusieurs heures. Listées
  dans le mail, avec leur lien.
- **Alertes Telegram** (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) : chaque annonce
  nouvelle et chaque événement de rang 1 des 12 dernières heures, une seule fois
  (table `alertes_envoyees`). `npm run listings -- --essai` envoie un message de test.
- **Alertes de perps** : chaque premier perp d'un token, quelle que soit la
  bourse, et chaque nouveau perp d'une bourse de rang 1 sur un token qui en avait
  déjà ailleurs. Les perps supplémentaires de rang 2 ne sont pas alertés.
- **Rendement atteignable** : le suivi mesure aussi le rendement depuis
  l'ouverture du premier perp, seul moment où une vente à découvert devient
  possible, et le niveau du prix à cet instant par rapport au départ.
- **Short simulé** : pour chaque token, une vente à découvert ouverte au premier
  relevé après l'ouverture du premier perp, sortie au stop (`SIMU_STOP`, +30 %)
  ou à J+7 (`SIMU_JOURS`), nette du financement relevé (supposé facturé toutes les
  8 h) et de `SIMU_FRAIS` (0,6 %). Le stop sort au prix du relevé qui le franchit,
  pas à son niveau. Résumé : moyenne, médiane, gagnants, stoppés, pire trade.
- **Sortie de pré-marché** : un token né en pré-marché qui arrive en spot. Les
  hyperps d'Hyperliquid sont repérés par heuristique (×3 maximum, marge isolée
  seule) : à confirmer sur un cas réel.
- **Tokenomics** : flottant et FDV / capitalisation lus sur CoinGecko pour chaque
  token suivi. Le suivi donne les rendements bruts et nets de BTC à J+1, J+3, J+7,
  J+30, le plus haut et le plus bas depuis le lancement, et sépare les médianes
  selon le flottant, au-dessous ou au-dessus de 20 %.

#### Actions et ETF exclus

Binance spot, MEXC spot et Hyperliquid cotent des actions tokenisées sans les
catégoriser. Le rapport et le suivi les écartent par trois règles : la table
`cex_exclus` (alimentée par la migration 010 et à compléter à la main), les noms
CoinGecko contenant « Tokenized », « bStocks » ou « xStock », et le préfixe EQ
suivi d'au moins trois lettres. Pour exclure un ticker qui passe encore :

```bash
clickhouse-client --password -q "INSERT INTO pumpfun.cex_exclus (base, raison) VALUES ('XYZ', 'action')"
```

Une source n'alerte le mail que si elle est **en panne** : muette depuis trois
heures, ou en échec plus d'une fois sur deux. Un échec ponctuel ne fait que
dater une cotation une heure plus tard ; il est signalé comme intermittent.

#### Source CoinGecko — les lancements sur DEX

Les bourses centralisées ne voient pas un token lancé sur PancakeSwap ou Raydium.
CoinGecko le référence après vérification, en général un à trois jours après la
création du pool. Chaque relevé lit la liste complète de CoinGecko, avec les
adresses de contrat ; un identifiant jamais vu est un ajout. Le rapport liste les
ajouts dont le volume sur 24 h dépasse `COINGECKO_VOLUME_MIN` (100 000 $ par
défaut), avec leur chaîne, leur adresse de contrat et les bourses qui les cotent
déjà, ou « DEX seulement ».

Clé « Demo » gratuite dans `.env` : `COINGECKO_API_KEY`. Sans clé, la source est
ignorée sans gêner le reste du relevé. Le relevé horaire consomme environ
50 appels par jour sur les 10 000 par mois de l'offre.

#### Suivi des lancements — ce qu'ils deviennent à J+1, J+7, J+30

Chaque relevé lit aussi les tickers groupés des huit bourses (un appel par bourse
et par marché, quel que soit le nombre de tokens) et garde, pour chaque token
lancé depuis moins de 35 jours, son prix, son taux de financement, son intérêt
ouvert et son volume, dans `suivi_lancements`. `npm run listings -- --suivi`
donne le rendement médian des lancements de rang 1 à J+1, J+7 et J+30 et la part
en baisse, puis la ligne de chaque token ; le récap du matin l'inclut.

- **Le prix est la médiane de toutes les bourses** au même relevé, en paires
  dollar seulement.
- **« Départ manqué »** : premier relevé plus de 6 h après le lancement. Le
  rendement part alors du premier prix connu, et le token est exclu des médianes.
- **Le financement est une moyenne entre bourses** dont les périodes diffèrent
  (8 h, 4 h, 1 h pour Hyperliquid) : un indicateur de sens, pas un coût exact.
  OKX ne publie le sien qu'instrument par instrument et n'y figure pas.

### `npm run profiles` — devs, wallets, clusters

Reconstruit intégralement trois tables dérivées (ce sont des agrégats de toute
l'histoire capturée, relançables sans risque) :

- **`dev_profiles`** (1 ligne/dev) : tokens créés, taux de graduation, taux de
  rug, SOL acheté et vendu par le dev sur ses propres tokens, délai médian
  jusqu'à sa première vente, heure de lancement modale, intervalle médian entre
  deux lancements.
- **`wallet_pnl`** (1 ligne/wallet) : PnL réalisé sur les positions **closes**
  (le wallet a revendu ≥ 99 % des tokens achetés), win rate, multiple médian.
  Les positions ouvertes sont comptées mais exclues du PnL : les valoriser
  supposerait un prix de sortie que la courbe ne donnerait pas.
- **`wallet_clusters`** : composantes connexes du graphe de financement.

```bash
npm run profiles
npm run profiles -- --hub-degree 50   # seuil d'exclusion des hubs
```

### Portée réelle des clusters — à lire avant de s'en servir

Le graphe est construit sur `sol_transfers`, donc sur les transferts **internes
aux transactions qui touchent Pump.fun**. Or un dev se fait financer dans une
transaction ordinaire, qui ne touche pas Pump.fun : cette arête-là, la capture
ne la voit jamais. Concrètement, sur un échantillon de quelques heures, 85 000
arêtes brutes tombent à **73** une fois gardées les seules qui relient deux
acteurs réels.

Trois filtres sont appliqués, chacun pour une raison :

| Filtre | Pourquoi |
|---|---|
| `kind = 'transfer'` | `create_account` est du loyer de compte, pas du financement |
| montant ∉ {2074080, 2039280, 1844400} | minimums d'exemption de loyer (création d'ATA) |
| les deux extrémités sont des acteurs | sinon on relie des comptes techniques (ATA, PDA, vaults) que des milliers d'inconnus touchent en commun |

Sans le troisième, une seule composante avale 90 % des wallets et le signal
disparaît. Avec, les composantes sont petites et interprétables — le premier
cluster observé regroupait 7 wallets, tous devs, 14 tokens créés en commun.

**Pour l'ascendance complète d'un wallet, il faut un crawl RPC ciblé**
(`getSignaturesForAddress` sur les devs d'intérêt, remonter au premier
financement). C'est peu coûteux — quelques centaines de wallets — et ça reste à
outiller.

## Déploiement sur un VPS OVH

OVHcloud n'offre pas de ClickHouse managé (leur offre « Public Cloud Databases » couvre PostgreSQL, MySQL, MongoDB, Kafka, OpenSearch…, pas ClickHouse). Ce n'est pas un problème : ClickHouse est open-source et s'auto-héberge très bien sur un VPS — c'est le montage prévu ici, capture et base sur la même machine.

### 1. Choix du VPS

- **Gabarit** : 4–8 vCPU, 16 Go de RAM, disque NVMe. ClickHouse est à l'aise à partir de 8 Go ; en dessous de 4 Go il souffre.
- **Région** : choisis le datacenter OVH **le plus proche de ton endpoint Triton** et vérifie au ping (< 10–20 ms idéalement). Les validateurs Solana et les endpoints des fournisseurs sont concentrés en Europe (Amsterdam/Francfort) et aux US — un VPS OVH à Gravelines/Roubaix/Strasbourg convient bien pour un endpoint européen.
- **Disque** : la table `raw_transactions` est le poste principal — ordre de grandeur de 1 à 3 Go/jour compressé ZSTD (dépend de l'activité de Pump.fun). Prévois 200 Go+ ou surveille ; les partitions journalières permettent de purger le brut ancien si besoin (`ALTER TABLE … DROP PARTITION`), les tables décodées restant petites.

### 2. Installer ClickHouse (Ubuntu/Debian)

```bash
sudo apt-get install -y apt-transport-https ca-certificates curl gnupg
curl -fsSL https://packages.clickhouse.com/gpg/clickhouse-key.gpg \
  | sudo gpg --dearmor -o /usr/share/keyrings/clickhouse-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/clickhouse-keyring.gpg] https://packages.clickhouse.com/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/clickhouse.list
sudo apt-get update
sudo apt-get install -y clickhouse-server clickhouse-client   # définir le mot de passe de `default` quand demandé
sudo systemctl enable --now clickhouse-server
clickhouse-client --password   # sanity check : SELECT 1
```

Sécurité :
- **Ne pas exposer ClickHouse sur Internet.** Par défaut il n'écoute que sur localhost — garde ça (la capture tourne sur la même machine). N'ajoute jamais `listen_host: 0.0.0.0` ; pour requêter depuis ton poste, passe par un tunnel SSH : `ssh -L 8123:localhost:8123 user@vps`.
- Mets un mot de passe à l'utilisateur `default` (proposé à l'installation) et reporte-le dans `.env`.
- Pare-feu minimal : `ufw allow ssh && ufw enable` (rien d'autre d'ouvert).

### 3. Lancer la capture en service systemd

```bash
sudo useradd -r -m -s /usr/sbin/nologin pumpfun
sudo mkdir -p /opt/pumpfun && sudo chown pumpfun /opt/pumpfun
# en tant que pumpfun : cloner le repo dans /opt/pumpfun, puis
cd /opt/pumpfun/LOL/capture && npm install && cp .env.example .env  # remplir .env
npm run migrate && npm run build
```

`/etc/systemd/system/pumpfun-capture.service` :

```ini
[Unit]
Description=Capture Pump.fun (Triton gRPC -> ClickHouse)
After=network-online.target clickhouse-server.service
Wants=network-online.target

[Service]
User=pumpfun
WorkingDirectory=/opt/pumpfun/LOL/capture
ExecStart=/usr/bin/env node dist/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pumpfun-capture
journalctl -u pumpfun-capture -f    # suivre la ligne de santé toutes les 30 s
```

`Restart=always` + la reconnexion gRPC interne = la capture survit aux redémarrages du VPS, aux coupures réseau et aux incidents de l'endpoint. Les trous éventuels sont enregistrés dans `capture_gaps` pour la réconciliation de phase 2.

## Notes de conception

- **L'horloge de référence est le slot**, pas l'horloge murale : toutes les études de la phase 4 se font en temps-slot (~400 ms), ce qui rend la recherche indépendante du jitter de réception.
- **`raw_transactions` d'abord** : tout bug de décodeur est récupérable tant que le brut est là. Désactivable via `CAPTURE_RAW=0` si le disque devient une contrainte (déconseillé au début).
- Commitment `processed` par défaut : latence minimale, au prix de rares slots de forks abandonnés — acceptables pour la capture, la réconciliation `confirmed` arrive en phase 2.
