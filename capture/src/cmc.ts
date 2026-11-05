import { ClickHouseClient } from "@clickhouse/client";

// Source CoinMarketCap : les 200 derniers tokens ajoutés, qui précèdent souvent
// leur arrivée sur CoinGecko. Clé « Basic » gratuite dans .env (CMC_API_KEY) :
// 10 000 crédits par mois, le relevé horaire en consomme un par passage, soit
// environ 720. Sans clé, la source est ignorée.

const VOLUME_MIN = Number(process.env.COINGECKO_VOLUME_MIN ?? 100_000);

function cle(): string | undefined {
  // Seuls lettres, chiffres et tirets : un copier-coller ramène parfois des
  // bordures de tableau ou des espaces, que fetch refuse dans un en-tête
  return (process.env.CMC_API_KEY ?? "").replace(/[^A-Za-z0-9-]/g, "") || undefined;
}

interface TokenCmc {
  id: number;
  symbol: string;
  name: string;
  date_added: string;
  platform?: { name?: string; token_address?: string } | null;
  quote?: { USD?: { volume_24h?: number; market_cap?: number } };
}

async function derniersAjouts(): Promise<TokenCmc[]> {
  const reponse = await fetch(
    "https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest?sort=date_added&sort_dir=desc&limit=200&convert=USD",
    { headers: { "X-CMC_PRO_API_KEY": cle()!, accept: "application/json" }, signal: AbortSignal.timeout(60_000) },
  );
  if (!reponse.ok) throw new Error(`CoinMarketCap HTTP ${reponse.status} : ${(await reponse.text()).slice(0, 150)}`);
  const j: any = await reponse.json();
  const liste = (j.data ?? []) as TokenCmc[];
  if (liste.length === 0) throw new Error("CoinMarketCap : liste vide");
  return liste;
}

const chDate = (v: string | number) => new Date(v).toISOString().slice(0, 19).replace("T", " ");

export async function releverCmc(ch: ClickHouseClient, maintenant: number): Promise<void> {
  if (!cle()) return;
  let liste: TokenCmc[];
  try {
    liste = await derniersAjouts();
  } catch (err) {
    console.error(`[listings] cmc : ${err}`);
    return;
  }
  const connus = new Map(
    (
      await (
        await ch.query({ query: "SELECT id, initiale, toString(vu_le) AS vu FROM cmc_tokens FINAL", format: "JSONEachRow" })
      ).json<{ id: string; initiale: number; vu: string }>()
    ).map((l) => [Number(l.id), l]),
  );
  const premier = connus.size === 0;
  // Tous sont réinsérés pour mettre à jour volume et capitalisation ; la date
  // de première vue et le drapeau de référence sont conservés
  await ch.insert({
    table: "cmc_tokens",
    values: liste.map((t) => {
      const deja = connus.get(t.id);
      return {
        id: t.id,
        symbole: String(t.symbol ?? "").toUpperCase(),
        nom: t.name ?? "",
        chaine: t.platform?.name ?? "",
        contrat: t.platform?.token_address ?? "",
        ajoute_le: chDate(t.date_added),
        vu_le: deja ? deja.vu : chDate(maintenant),
        volume: Number(t.quote?.USD?.volume_24h) || 0,
        mcap: Number(t.quote?.USD?.market_cap) || 0,
        initiale: deja ? Number(deja.initiale) : premier ? 1 : 0,
      };
    }),
    format: "JSONEachRow",
  });
  const nouveaux = liste.filter((t) => !connus.has(t.id)).length;
  console.log(`[listings] cmc : ${premier ? "relevé de référence" : `${nouveaux} nouveaux`}`);
}

export async function essaiCmc(): Promise<void> {
  if (!cle()) {
    console.log("cmc            CMC_API_KEY absent de .env");
    return;
  }
  try {
    const liste = await derniersAjouts();
    console.log(`cmc            ${liste.length} derniers ajouts, le plus récent : ${liste[0].symbol} ${liste[0].date_added}`);
  } catch (err) {
    console.log(`cmc            ÉCHEC : ${err}`);
  }
}

// Ajouts récents au-dessus du seuil de volume, en signalant ceux que CoinGecko
// n'a pas encore (même adresse de contrat, sinon même ticker ajouté récemment)
export async function rapportCmc(ch: ClickHouseClient, jours: number, avecDetail: boolean): Promise<void> {
  if (!cle()) return;
  const ajouts = await (
    await ch.query({
      query: `SELECT symbole, nom, chaine, contrat, toString(ajoute_le) AS ajoute, volume, mcap,
                     (contrat != '' AND lower(contrat) IN (
                        SELECT lower(arrayJoin(JSONExtractKeysAndValues(contrats, 'String')).2) FROM cg_tokens FINAL))
                     OR symbole IN (SELECT symbole FROM cg_tokens FINAL WHERE initiale = 0) AS sur_cg
              FROM cmc_tokens FINAL
              WHERE initiale = 0 AND ajoute_le >= toStartOfDay(now()) - INTERVAL {jours:UInt32} DAY
              ORDER BY volume DESC`,
      query_params: { jours },
      format: "JSONEachRow",
    })
  ).json<{ symbole: string; nom: string; chaine: string; contrat: string; ajoute: string; volume: number; mcap: number; sur_cg: number }>();
  const retenus = ajouts.filter((a) => Number(a.volume) >= VOLUME_MIN);
  const absents = retenus.filter((a) => !Number(a.sur_cg));
  const k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M$` : `${Math.round(n / 1e3)} k$`);
  console.log(
    `\nCoinMarketCap (${jours} j) : ${ajouts.length} tokens ajoutés, ${retenus.length} au-dessus de ${k(VOLUME_MIN)}` +
      `, dont ${absents.length} pas encore sur CoinGecko`,
  );
  if (!avecDetail) return;
  for (const a of retenus) {
    console.log(
      `  ${a.symbole.padEnd(10)} ${a.nom.slice(0, 28).padEnd(28)} vol ${k(Number(a.volume)).padStart(8)}` +
        `  mcap ${k(Number(a.mcap)).padStart(8)}  ${a.ajoute.slice(0, 16)}${Number(a.sur_cg) ? "" : "  PAS SUR COINGECKO"}` +
        (a.contrat ? `\n      ${a.chaine} ${a.contrat}` : ""),
    );
  }
}
