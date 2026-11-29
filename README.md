# Established contact verification

Base revision `71bc2077a062d6079370883705a3758bb20cfdf0`  
Head revision `ee299a0798cda57dd21778493ee529154105b3db`

Each pair shows the same synthetic contact, Erin (`@erin`, EZB2GDXK…zqPnDPZ), in pinned Chromium at 1280×820. The `dashpay-registered` and `dashpay-avatars` scenarios model the same contact before and after the corrected classification. The engine's Rust regressions exercise the matched and missing provenance records.

| Capture | State |
| --- | --- |
| `contacts-list` | Contacts list and Erin's detail pane |
| `avatars-contacts` | The Contacts list with contact pictures enabled |
| `add-contact` | The Contacts list alongside Add a New Contact search |
| `add-contact-my-qr` | The Contacts list alongside My QR |
| `pay-picker` | The Pay contact picker scrolled to Erin |
| `pay-selected` | Erin selected in Pay |

The false Unverified badge disappears from Erin's row or recipient label and from her detail pane. Both revisions use fixture data.
