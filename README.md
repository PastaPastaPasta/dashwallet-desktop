# Established contact verification

Base revision `bd619e2723b7f3eda96bacd35e517f2a1fdd84d2`  
Head revision `247eda511dec466aef44cb9851292d36e51708b0`

Each pair uses the same synthetic fixture contact, Erin (`@erin`, `EZB2GDXK…zqPnDPZ`), at 1280×820 in the pinned Chromium image. The base is `main` before this branch, and the after captures are from the merged branch head.

| Capture | State |
| --- | --- |
| `contacts-list` | Contacts list and Erin's details |
| `avatars-contacts` | Contacts with pictures enabled |
| `add-contact` | Contacts with Add a New Contact search |
| `add-contact-my-qr` | Contacts with My QR open |
| `pay-picker` | Pay contact picker |
| `pay-selected` | Pay with Erin selected |

The **Unverified** badge appears in the base for the established contact and is absent at the merged head. The unchecked-contact e2e states continue to show the warning. All captures use fixture data.
