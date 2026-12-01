# Festivals & seasons

Around Christmas, Easter, Halloween and thirty other festivals, Tiedenwerk dresses Home for the occasion: a colour wash over the screen, small decorations on the cards, a costume for each child's creature, and now and then a visitor flying across the wall -- the sleigh at Christmas, the Easter bunny hopping along the cards, fireworks at New Year. Nothing about the day's content changes; the board just looks like the time of year.

<img src="images/festival-christmas-portrait.png" alt="Home on a portrait wall screen on 24 December: snow-capped cards, a Christmas colour wash and the creatures in festive outfits" width="420"/> <img src="images/festival-easter-portrait.png" alt="Home on a portrait wall screen on Easter Sunday: spring decorations on the cards and the creatures dressed for Easter" width="420"/>

## Switching festivals on and off

**Settings → Design → Festivals** (*Design → Feste*), behind the settings PIN like all settings.

- **Festivals on Home and the screensaver** (*Feste auf der Startseite und dem Bildschirmschoner*) is the one switch for all of it. It is on to begin with; off, no festival shows anywhere.
- **Per festival**, each has its own switch. To begin with, the ones common in the family's country are ticked, following the holiday region under **Settings → Holidays**. As soon as anyone in the family ticks or unticks one, the list is the family's own and no longer follows the region; *Back to your country's festivals* (*Zurück zu den Festen eures Landes*) undoes that.
- **Preview** (*Vorschau*) next to each festival shows it on this screen for two minutes, whatever the date: sample cards with the decorations, and the visitor straight away and then every 20 seconds. It ends early with *Stop* or when you leave the page. `/?festival-preview=<id>` does the same on Home.

Which festivals are ticked to begin with:

| Holiday region | Ticked |
|---|---|
| Germany, Austria, Switzerland | Christmas, New Year's Eve, Easter, St Nicholas, St Martin, national day |
| Netherlands | Christmas, New Year's Eve, Easter, St Nicholas, St Martin, King's Day |
| United Kingdom | Christmas, New Year's Eve, Easter, Halloween |
| United States | Christmas, New Year's Eve, Easter, Halloween, Thanksgiving, national day |
| France | Christmas, New Year's Eve, Easter, national day |
| no region set | Christmas, New Year's Eve |

The community festivals, and Mother's and Father's Day, are never ticked for you: which ones a family keeps is the family's to say.

## The festivals

| Festival | When it shows |
|---|---|
| Christmas (*Weihnachten*) | First Sunday of Advent to 6 January |
| New Year's Eve (*Silvester*) | 31 December until half past midnight; fireworks from midnight |
| Easter, Orthodox Easter | Palm Sunday to Easter Monday |
| Carnival (*Karneval*) | The week up to Shrove Tuesday |
| St Nicholas (*Nikolaus*) | 5 and 6 December |
| St Martin's Day (*Sankt Martin*) | 11 November; the lantern walk from dusk |
| Halloween | 24 to 31 October |
| Día de Muertos | 31 October to 2 November |
| Thanksgiving | The fourth Thursday of November and the weekend |
| St Patrick's Day | 17 March |
| Valentine's Day (*Valentinstag*) | 14 February |
| Mother's Day, Father's Day (*Muttertag*, *Vatertag*) | The country's own day |
| National day (*Nationalfeiertag*) | The country's own day; fireworks from dusk |
| King's Day (*Koningsdag*) | 27 April (the 26th when the 27th is a Sunday) |
| Three Kings' Day, Orthodox Christmas | 5–6 January, 7 January |
| Midsummer (*Mittsommer*) | Two days around 24 June |
| Lunar New Year (*Mondneujahr*) | New Year's Eve to the Lantern Festival |
| Ramadan, Eid al-Fitr, Eid al-Adha | The month (lanterns after sunset); three days; four days |
| Hanukkah (*Chanukka*), Passover (*Pessach*), Purim, Sukkot | Eight nights, one more light each night; eight days; one day; seven days |
| Nowruz, Yalda Night, Diwali, Holi | From the eve; one night; five days; eve and day |
| Dragon Boat Festival, Mid-Autumn Festival | One day each |

When two overlap, the shorter one has its days: St Nicholas takes over from Christmas on 5–6 December, New Year's Eve on the 31st.

## What changes

| Where | What |
|---|---|
| **The whole screen** | A soft wash in the festival's two colours, one from the top, one from the bottom. |
| **Home's cards** | Small decorations on the card edges or in their padding -- snow on the cards at Christmas, bunting and eggs at Easter -- never over text. Only on Home's standard grid: a Home arranged under [[Layouts]] keeps its own look. |
| **The Tasks card on St Nicholas** | A boot stands on its top edge: empty on the 5th, filled on the morning of the 6th. |
| **The creatures** | Each child's creature wears the festival's outfit in place of their own item in that slot -- on the creature widget, the Tasks page, Rewards, Pocket Money and walking along Home. A child who would rather not can switch it off at **Rewards → Change look → Festival outfits** (*Festtagskleidung*). See [[Creatures & rewards|Creatures-and-Rewards]]. |
| **The visitor** | About every two minutes, for some ten seconds, the festival's visitor crosses the screen (the first about 15 seconds after a screen opens). Tap it once and it sets off a small effect, and the creatures on that screen cheer. |
| **The screensaver** | The visitor flies there too, and the creatures walking along the screensaver wear their outfits. The cards and their decorations are not on the screensaver. |

## Weather effects and animations

Festivals and the [weather effects](OpenWeatherMap) (Settings → Weather → *Weather effects on Home*) are one scene: snow and rain fall in front of the visitor, a gust pushes it, fog fades it and a storm darkens it. Neither waits for the other, and either works without the other.

Each screen's **Animations** setting (**Settings → Design → Animations**: *On*, *Reduced*, *Off*; *An*, *Reduziert*, *Aus*) decides how much of it moves:

| Animations | Festivals | Weather effects |
|---|---|---|
| **On** | Everything: wash, decorations, outfits, the visitor | Everything |
| **Reduced** | The still layers: wash, decorations and outfits, no visitor | The still layers: frost at the edges, haze, the darker sky; no falling snow or rain, no lightning |
| **Off** | The colour wash only | Nothing |

A wall display on a Raspberry Pi is the measure: the decorations are drawn once and stand still, and only the visitor and the weather move.

## Adding a festival

Every festival is a kit: its dates, colours, card decorations, outfit and visitor, in one place. [Adding a festival](https://github.com/svenger87/tiedenwerk/blob/main/docs/festivals/ADDING-A-FESTIVAL.md) (`docs/festivals/ADDING-A-FESTIVAL.md`) walks a contributor through one, from the date rule to the review in the festival gallery.
