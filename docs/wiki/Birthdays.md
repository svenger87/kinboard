# Birthdays

The `/birthdays` page — family + extended-family birthday tracking with countdown + a year-ring visualization.

![Birthdays — year ring visualization + chronological list](images/birthdays-year-ring.png)

## Adding birthdays

Tap **+ Add birthday** on the page or via Settings → Family members → people who have a birthday recorded show up automatically.

Birthday entry asks for:

- **Name**
- **Date** — day and month; the **year is optional**. With a year, the page shows the age the person is turning; without one, no age is shown anywhere (the page, the dashboard, the screensaver, the Integration API, AI assistants, Home Assistant), so a missing year never turns into a wrong age. The form has a **Year unknown** choice for that. A birthday added without a year in an earlier version still carries the year it was entered and, from the next New Year on, would show an age: open it and pick *Year unknown* to fix it.
- **Person** (optional) — if this birthday is for an existing family member, link to their row to inherit color
- **Photo** (optional) — shown on the hero card, the year-ring dot, and the list, instead of the linked person's avatar
- **Notes** (optional) — gift ideas, what they like, allergies for kid party invites

## Importing from your contacts

Got the birthdays in an address book already? Tap **Import** at the top of the page and pick a file:

- **Google Contacts:** open contacts.google.com, select the contacts (or a label such as *Family*), then **Export → Google CSV**.
- **iPhone / Apple Contacts / Android / Outlook:** export the contacts as a **vCard** file (`.vcf`). On a Mac, Contacts → File → Export → Export vCard.

Before anything is saved you see every contact in the file:

- **new**: has a birthday and will be added (ticked; untick the ones you don't want),
- **already there**: a birthday with the same name and day is already on the list, so it isn't added twice (a year on one side and none on the other still counts as the same birthday),
- **no birthday**: skipped (hidden behind *Show … without a birthday*).

Imported birthdays go on the family's list, with the usual one-week reminder, not linked to a family member; edit one afterwards to change that. Contacts whose birthday has no year (Google and Apple allow that) come in without one and show no age.

**Photos.** A vCard from an iPhone, Android or Apple Contacts usually has the photo inside the file, and it comes along. A Google Contacts export only links to its photos: Tiedenwerk downloads each linked photo once and keeps it on your server, so no screen ever loads it from Google. If a link can't be downloaded (whether Google's links work without signing in isn't something we could check), that birthday is simply imported without a photo; the import never fails because of a photo. Google's generated letter pictures (a letter on a coloured square, for contacts without a photo) are recognised and left out. Kept photos are scaled down and stored with the other uploaded pictures (`birthday-images`), so they're part of the uploaded-files backup.

## Keeping them in step with Google Contacts

Rather than exporting a file now and then, a family that uses Google Contacts can have the birthdays of one **label** kept in its list. It's in **Settings → Google**, under *Birthdays from Google Contacts*, once Google is connected (see [Google Calendar](Google-Calendar)).

- **Its own switch, on the same Google connection.** Nothing about contacts is read until the family turns it on, and the permission to read contacts is asked for only then. A connection made before this existed doesn't have that permission: the card says so and offers **Connect again for contacts**, which asks Google for just that, read only. The calendars stay as they are.
- **Pick a label** (for example *Family*). Besides your own labels the list offers Google's *My contacts* and *Starred*. *My contacts* is every contact you have, so pick it only if you really want all their birthdays on the wall. Every contact in the label that has a birthday is added, with its photo if it has a real one (Google's generated letter pictures are left out). Photos are downloaded once and kept on your server, like the imported ones.
- **One way, and your changes win.** Tiedenwerk only reads from Google, never writes to it. A later change in Google (a new name, a corrected date, a new photo) is followed. A birthday you **edit** here is from then on yours and the sync leaves it alone; one you **delete** here stays deleted, also after the recycle bin is emptied. A contact that leaves the label, or loses its birthday in Google, leaves the birthday here as it is: the sync never deletes anything.
- **Already on the list?** A birthday with the same name and day (typed in, or imported from a file before) is taken over by the sync rather than added a second time.
- It runs every hour, and right away when you turn it on or tap **Sync now**.

Birthdays without a linked person stay separate from the family-member list. Useful for:

- Grandparents who aren't on the dashboard but you want to remember
- Friends and extended family
- Children's classmates whose parties you need to plan around

## Year ring

The headline UI element: a circular SVG showing 12 month sectors, today as a tick mark, and one colored dot per upcoming birthday positioned by date. Birthdays in the next 30 days are larger + show the person's name.

<img src="images/birthdays-year-ring.png" alt="Birthdays year-ring view: monthly arc with upcoming birthdays" width="420"/>

The center shows the total count of tracked birthdays.

## List view

Below the ring: a chronologically-sorted list of birthdays, **starting from today and wrapping to next year**. Each card shows:

- Avatar / colored dot
- Name + age the person is turning
- Date (formatted per locale)
- Days until / "Today!" / "Tomorrow"
- Linked notes (gift ideas, etc.)

The first card (closest birthday) is enlarged for emphasis.

## Dashboard integration

The dashboard's **birthday widget** surfaces:

- The **next 3** upcoming birthdays
- A "🎂 happening today" banner if anyone has a birthday today

The today-strip ribbon also shows birthday names if today's the day.

## Reminders

Push notifications for birthdays: enable the per-device toggle in **Settings → Notifications**, then set how much lead time you want per birthday — each birthday entry has its own **notify N days before** field, so a birthday that needs gift-shopping time can get a week's notice while others get a same-day nudge. Runs on the same cron infra as the [todo daily digest](Notifications#server-side-cron) and respects quiet hours. See [Notifications → Birthday reminders](Notifications#birthday-reminders).

You can also add a Google Calendar entry the day before any birthday and it'll show up via the regular [Calendar](Calendar) events flow if you want it integrated with the calendar widget too.

## Persistence

- Stored in `public.birthdays`. A birthday without a year is stored in the year 2400 with `year_known = false` (migration `102_birthday_year_known.sql`), so even code that only compares the year with today's reads it as "no year"
- A birthday kept in step with Google Contacts carries the contact's `contact_source` (People API resourceName) and `contact_sync` (what the sync last wrote; empty once you edited it here), migration `103_birthday_contact_source.sql`. A synced birthday deleted here stays in the recycle bin as a row the sync sees; once it is purged, a trigger records the contact in the server-only `birthday_contact_tombstones` table, so it doesn't come back. To let a contact come back after all, delete its row there
- One row per birthday (not aggregated by person)
- Real-time published — adding on a phone updates the ring on the kitchen wall in ~1 s
- Deleting a birthday shows an "Undo" toast that restores it exactly as it was

## Patterns that work well

- **Visual cue for kid parties:** the year ring makes it easy to see "oh there's two birthdays in May, plan accordingly"
- **Gift idea capture:** the notes field is a year-round dumping ground for ideas — "she liked the puzzle book at Anna's house, would be a good 8th-birthday gift"
- **Extended-family awareness:** add aunts/uncles/cousins so the kids learn to remember them too

## What's not supported

- **Anniversaries** (wedding, etc.) — workaround: add as a birthday with a date, name them "Wedding anniversary"
- **Birthday cards / message generation** — out of scope

## Related

- [People-and-Devices](People-and-Devices) — link birthdays to family members for color matching
- [Calendar](Calendar) — birthdays also appear as all-day events on the calendar
- [Dashboard](Dashboard) — birthday widget
