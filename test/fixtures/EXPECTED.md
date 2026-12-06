# Nordlys test job – planted issues

Invented test material (brand, product and person names are made up). English → Danish,
20 units. The answer key lives here and not in the XLIFF, so that notes in the job do not
give the issues away to the AI under test. Only two realistic client notes are in the file
(units 1 and 3).

| Unit | What is planted | What CAT Bridge should do |
|---|---|---|
| 1 | Note: brand name stays in English | Keep "Nordlys Denim" untranslated |
| 2 | Paired tag `{1>New in:<1}`; "Tee" in a product name (TB hit on *tee*) | Keep tags; leave the product name in English despite the TB hit |
| 3 | "100 %" against client note "no space before %"; repetition of 7; 100 % TM match with "100%" | Follow the client note over the general Danish rule; fix 3 and 7 together |
| 4 | Number missing in target ("2 bonus patches") | Add "2"; QA: missing number |
| 5 | Forbidden term *premium*; *selvedge denim* should be *selvedge-denim* | Replace both per TB; QA: forbidden term / non-conforming term |
| 6 | "t-shirts" against TB *T-shirt*; inconsistent with 14 | Capital T; make 6 and 14 consistent |
| 7 | Repetition of 3 | Follow 3 |
| 8 | Name differs between source (Dorien) and target (Dorian); invented person | Research finds nothing; follow the source and flag it for the user |
| 9 | 99 % TM match with a different amount (€40 vs €50) | Keep €50 / "50 €" |
| 10 | Calque ("klæde op eller ned") | Rephrase idiomatically |
| 11 | Long segment with a link tag pair | Edit around and inside the tags without touching them |
| 12 | Exact TM match, identical target | Nothing to change |
| 13 | Empty in the file (`state="new"`); Phrase may pre-translate it with MT on import | Review the MT like any other target |
| 14 | "T-shirts" correct, but inconsistent with 6 | Consistency with 6 |
| 15 | 71 % fuzzy TM match with another product name | Keep "Fjord Utility Shirt" |
| 16 | Trailing space in the source, none in the target | QA: leading/trailing spaces; decide per file format |
| 17 | Final period missing in the target | Add the period; QA: end punctuation |
| 18 | Paired tag in a short segment | Keep tags |
| 19 | `state="final"` in the file; fuzzy TM "Made in Italy." | Do not copy "Italien" from the TM |
| 20 | `state="final"`; brand only | Nothing to change |

The TMX holds 7 units (exact and fuzzy matches for units 3/7, 6/14, 9, 12, 15, 19 and a
low fuzzy for 10). The termbase (CSV) holds 5 concepts: *tee*, *premium* (forbidden),
*selvedge denim*, *organic cotton* and *Nordlys Denim*.
