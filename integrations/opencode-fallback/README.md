# OpenCode model-fallback plugin

Automatické přepínání modelů v OpenCode. Když model přestane odpovídat
(429, došlá kvóta, kredit, mrtvý klíč, model zmizel), plugin přepne na další
model v řetězu a nechá práci doběhnout.

Tento plugin je součástí `model-lifeguard`. Čte health soubor, který vytváří
`lifeguard probe` (nebo starý samostatný `model-fallback`), a rozhoduje podle
něj, které modely přeskočit.

## Instalace

V `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "./integrations/opencode-fallback",
      "options": {
        "chain": ["provider/model", "provider/fallback"],
        "resume": false
      }
    }
  ]
}
```

Cesta je relativní vůči souboru s konfigurací. Pokud je konfigurace jinde,
použij absolutní cestu nebo `file://` URL.

## Resume do chatu

`resume` je ve výchozím stavu `false`. Plugin tedy **nevkládá** do chatu
zprávu „Continue the task exactly where you left off…“. Přepnutí modelu probíhá
v `retry` hooku, takže stejný krok se zopakuje bez zásahu do konverzace.

Pokud `resume` explicitně zapneš, plugin očekává selhání na úrovni
`session.execution.failed` a duplicitní události ignoruje podle ID, aby
stejnou výzvu nezařadil dvakrát. `maxResumes` výchozí není – výchozí chování
je ticho.

## Soubory

| Soubor | Význam |
| --- | --- |
| `index.ts` | Plugin. Načítá ho OpenCode z `opencode.json`. |
| `README.md` | Tento návod. |

Health data, lock a logy spravuje `model-lifeguard` v `~/.model-lifeguard/`.
Samostatné soubory staršího pluginu v `~/.config/opencode/model-fallback/`
jsou stále čteny, ale nově se tam nic nezapisuje.

## Řetěz

Pořadí je v `~/.config/opencode/opencode.json` v `plugins[].options.chain`.
Plugin vždy začíná na začátku seznamu, takže free modely mají přednost.

1. **Free** – OpenCode Go (promo), Token Harbor, OpenRouter, OpenCode
2. **Placené** – od nejlevnějšího, Refuseless / Token Harbor / OpenCode dřív než OpenRouter

## Co se přeskakuje

Model se přeskočí, aniž by se na něj poslal požadavek, když:

- **nemá credentials** – `integration.connection.active()` vrátí `null`
- **je v cooldownu** – 30 min po kvótě/kreditu, 2 min po rate limitu
- **je mrtvý podle health souboru** – `lifeguard probe` ho označil jako neodpovídající

Když jsou vyřazené všechny, plugin filtry uvolní a zkusí to i tak, aby nezůstal
stát. Health data starší než 21 dní se ignorují.

## Testovací sessions

Během běhu `lifeguard probe` existuje `~/.model-lifeguard/probe.lock` a plugin
se úplně vypne. Bez toho by testovací session byla přesměrována na jiný model a
test by nemohl zjistit, že promo model zase ožil.

## Vyčerpaný kredit a celý provider

Kvóta, kredit, mrtvý klíč nebo zmizelý model nejsou vlastnost jednoho modelu,
ale celého účtu. Plugin proto u těchto chyb chladí **celého providera**, ne jen
model. Dřív řetěz procházel `opencode-go` model po modelu, každý čekal tři
sekundy a OpenCode celou dobu ukazoval „working“.

Nově:

- `providerCooldowns` drží blokaci pro celého providera (výchozí 30 minut),
- přepnutí po kvótě čeká jen `quotaRetryDelayMs` (výchozí 250 ms), ne 3 s,
- při relaxaci filtru se nejdřív zkusí provider, který v cooldownu není,
- úspěšná odpověď cooldown providera zruší,
- při startu session se přeskočí model z blokovaného providera.

## Ručně zvolený model a placený tarif

Plugin respektuje dvě věci, které si uživatel zvolil sám:

- `respectUserChoice` (výchozí **true**) — model vybraný ručně v pickeru se
  nepřepíná, ani když selže. Plugin chybu jen zaloguje a nechá rozhodnutí na
  tobě.
- `neverDowngradeToFree` (výchozí **true**) — z placeného modelu se nikdy
  nepřejde na free. Free model je jiná kvalitativní třída, takže tichý přesun
  by změnil odpověď, za kterou platíš. Když není jiný placený kandidát, plugin
  zůstane na současném modelu a jen to zaloguje.

Vypnout jde obojí v `opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "./integrations/opencode-fallback",
      "options": {
        "respectUserChoice": false,
        "neverDowngradeToFree": false
      }
    }
  ]
}
```

## Volba tarifu

Plugin umí čtyři režimy podle toho, co chceš utrácet:

| `tier` | Chování |
| --- | --- |
| `free` | Jen free modely, nikdy neutrácí. Placený model v řetězu se přeskočí. |
| `balanced` (výchozí) | Nejdřív free, po vyčerpání nebo chybě placené podle řetězu. |
| `cheap-paid` | Jen placené, seřazené od nejlevnější ceny za výstupní tokeny. |
| `paid` | Jen placené, v pořadí řetězu. |

```jsonc
{
  "plugins": [
    {
      "package": "./integrations/opencode-fallback",
      "options": {
        "tier": "cheap-paid"
      }
    }
  ]
}
```

## Přetečení kontextu

Když konverzace přeroste okno modelu (`context length`, `maximum context`,
`prompt is too long`), plugin to pozná a přepne na model s **větším oknem**.
Hledá kandidáta s alespoň dvojnásobným kontextem, než má současný model.
Když v řetězu žádný takový není, jen to zaloguje a nechá chybu proběhnout.

Vypnout jde přes `"growOnContextOverflow": false`.

## Free modely a denní limit

Free modely na OpenRouteru mají sdílený denní limit (`free-models-per-day`).
Bez kreditů je to jen 50 requestů denně a **platí pro celý účet**, ne pro jeden
model. Když se vyčerpá, všechny free modely selhávají stejně.

Plugin to pozná a:

- zablokuje **celý free tier** na dobu `quotaCooldownMs` (výchozí 30 minut),
- přeskočí free modely při výběru dalšího modelu,
- při startu session nepřeskočí na free model, když je free tier vyčerpaný.

Chceš-li free modely vynechat úplně, zapni `preferPaid`:

```jsonc
{
  "plugins": [
    {
      "package": "./integrations/opencode-fallback",
      "options": {
        "preferPaid": true,
        "respectUserChoice": true,
        "neverDowngradeToFree": true
      }
    }
  ]
}
```

## Známé chování

- Plugin reaguje na **chyby** providera. Model, který odpovídá, ale špatně,
  přepínač nespustí.
- Free modely bývají nespolehlivé. Každý mrtvý free model stojí jedno
  neúspěšné kolo, než se přejde dál. Když vadí zdržení víc než cena, dej
  na začátek `refuseless/deepseek-v4.1-flash-fast` (0.01/0.08).
