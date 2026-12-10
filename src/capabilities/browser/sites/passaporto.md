# Agenda Passaporto, the Polizia di Stato's passport bookings (passaportonline.poliziadistato.it)

Where an Italian citizen books the appointment to apply for, or renew, a passport at a Questura. Checked on 6 December 2026, up to the last step, without booking; step 1 again on 9 December.

## Before you start

- Ask once, in one message, everything the form needs that you don't know yet: where they want to go (see below), eye colour, height in cm, marital status, the ID document they will bring with its number, and whether they want to pick the passport up at the office or have it posted home (paid). Their address is the registered residence: read it from memory or from ANPR.
- Where to apply:
  - the Questura of the province they are **resident** in. The wizard lists its offices with the first free date ("PRIMA DISPONIBILITÀ"); tell the user that date;
  - the province where they are **domiciled**: allowed, but they have to explain why they can't go where they are resident;
  - a **post office** (Poste Italiane's Polis service), if their comune of residence or domicile is under 15,000 people and enabled. That is booked on poste.it or in the Poste app, not here.
  Give them the choice with the real dates, and let them pick.
- Costs: 42.70 euro for the booklet (a pagoPA notice can be made when booking) plus the 73.50 euro contributo amministrativo, a stamp bought at a tabaccheria. They bring two passport photos (ICAO), the old passport and their ID.
- Appointments for departures within 30 days go on the separate "prioritari" agenda, documented at the counter.

## Sign in

1. Do it yourself, without browser_ask_user_to_sign_in: open `https://passaportonline.poliziadistato.it/cittadino/n/sc/loginCittadino` with browser_open_page, close the notice with "OK", click "Entra con SPID", then the user's provider ("Accedi a SPID con Poste"). The provider's address carries a one-time state, so there is no direct link to open instead.
2. On Poste ID's page, use browser_ask_user_to_approve_in_app.
3. You land on "Ciao <NAME>!" with their appointments. A modal "Informativa privacy" may cover it: tick the checkbox `Accetto "termini privacy"` (the box, not the link inside its label, which opens the privacy page) and press "Conferma"; reading the notice is part of using the site. "Nuova richiesta" opens a small menu: click it and "Passaporto Elettronico" in one browser_click with `next`. The wizard's form loads a few seconds later (the address moves on to `.../sceltaComune`), so the page you get back may still show only the menu: call browser_read_page next, never click the menu again. Clicking "Nuova richiesta" again only starts over and wastes a minute each time.

## The wizard, step by step

1. **Who and where.** The first field is a drop-down list ("Altro richiedente" / "Me stesso"); in the page tree its "Me stesso" option has no name. Pick it with browser_select_option option="Me stesso" (a click never picks it): name, tax code, birth and residence then fill in from SPID. Never ask the user for them. "Dove si vuole richiedere il documento?": "Provincia di residenza", or "Provincia di domicilio" and type the comune (pick it from the suggestions). "Continua".
2. **Office.** A table of offices with their first free date ("PRIMA DISPONIBILITÀ"). It loads a few seconds after the page: if it says there is no office with free dates, read the page again (twice, a few seconds apart) before you believe it. Select one ("Seleziona sede"), "Continua".
3. **Date and time.** Days you can't pick read "(disabled)"; today comes selected, usually with no slot you can take. Click the first day after today that isn't disabled on its own (no `next`: the times are drawn again for that day, so refs read before are gone), and read the times in the result: a free one reads "HH:MM posti : N". The times arrive a moment after the click, so the result may still list the day before's: then call browser_read_page, never click the same day again (each click draws the list anew). Still the old day's after one read: skip that day and go on to the next; never more than two clicks on one day. No such time: click the next day. Collect the free times still ahead of now (not today's past hours) of the first three days that have some (one click per day), then call browser_ask_user_to_choose with up to 8 of them, like "Mon 14 Dec, 09:00 (2 places)". Nothing is held until you press "Continua", so asking costs nothing. **From 17:00 on, and on weekends and holidays, stop once they've chosen**: the Ufficio Passaporti is closed then and the office refuses every time it shows, so don't press "Continua" or hold anything; end the job as in "When the office isn't taking bookings" below, with the time they chose. Otherwise click the day they chose, then that time's cell, and "Continua" once the page shows it enabled (it stays disabled until a time is picked). A dialog says "Hai a disposizione 15 minuti per terminare la prenotazione": its "Chiudi" is what asks the office to hold the time, so press it once and read the page. **The time is held for 15 minutes from then**: fill the rest at once, don't stop to ask.
   "L'appuntamento selezionato non è più disponibile" after that "Chiudi" almost never means someone took the time: the office shows its times before it opens them for booking ("I nuovi appuntamenti saranno disponibili nel corso della giornata"), and then refuses every one, whatever the day. Outside office hours (evenings, nights, weekends) one refusal is enough; otherwise try one other time on another day. Then stop, never keep clicking times, and end the job as in "When the office isn't taking bookings" below.
4. **Details.** Eye colour, height, marital status, address and house number, email and phone (already filled), ID document type and number. Then two questions: **"Ha Figli Minori"** and **"Motivi Ostativi alla Richiesta del Passaporto"** (a court order, a conviction or unpaid child support that stops them from having one). These are the user's own declarations: the guard refuses them even when the user told you the answer. Fill in everything else, then call browser_ask_user_to_act: ask them to answer those two questions and press "Continua". You go on by yourself once the page moves.
5. **Parents.** Only for a minor; skipped otherwise.
6. **Collection.** "Ritiro presso Ufficio Passaporti" (an email says when it is ready) or "Spedizione con le Poste Italiane" (paid; recipient and address).
   The last button, **"Salva Appuntamento", books.** There is no summary page before it. The guard refuses it: tell the user the office, the day and the time, then call browser_ask_user_to_act so they can press "Salva Appuntamento" themselves. A privacy notice may follow; accepting it is part of the booking, so they accept it in the same view.

## When the office isn't taking bookings

Each Questura opens its online agenda at its own hours. **Questura di Piacenza: on the Ufficio Passaporti's working days (Monday to Friday), from 08:00** (its "Orari e uffici" page on questure.poliziadistato.it). For another office, its page there says when; if you can't tell, say "on working days, in office hours".

- **The task** ends with one message: the office isn't taking bookings now and when it opens (the next opening: tomorrow at 08:00, or Monday when today is Friday or the weekend), the time the user chose, if they chose one, and the other free times it saw (up to 6, like "Mon 14 Dec 09:00"), and an offer: "Shall I block 08:00–08:30 in your calendar so you book it then, with a reminder?". It creates nothing itself, and never says it will book at 08:00 on its own: booking needs the user's PosteID approval, so the block is for them.
- **The chat**, when the user says yes: composio_add_calendar_block with title "Prenotare passaporto – Questura di Piacenza", start at that next opening (08:00), 30 minutes, the time they chose and the other free times seen and https://passaportonline.poliziadistato.it in the notes, reminder 10 minutes before. Then confirm the day and time in a few words, and offer to start the booking with them at 08:00 when they're ready. Nothing else to schedule: the calendar's reminder is the reminder.

## On the way

- Don't go back to step 1 with "Indietro" to change where: the site answered "url non autorizzata". Open the wizard again from "Nuova richiesta" instead.
- After booking, the Polizia emails the filled-in application form (modulo 308) and what to bring.
