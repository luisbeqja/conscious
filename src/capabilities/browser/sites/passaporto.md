# Agenda Passaporto, the Polizia di Stato's passport bookings (passaportonline.poliziadistato.it)

Where an Italian citizen books the appointment to apply for, or renew, a passport at a Questura. Checked on 6 December 2026, up to the last step, without booking.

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
3. You land on "Ciao <NAME>!" with their appointments. "Nuova richiesta" → "Passaporto Elettronico" opens the wizard: `https://passaportonline.poliziadistato.it/cittadino/a/sc/wizardAppuntamentoCittadino/home`.

## The wizard, step by step

1. **Who and where.** Choose "Me stesso" in the first menu: name, tax code, birth and residence fill in from SPID. "Dove si vuole richiedere il documento?": "Provincia di residenza", or "Provincia di domicilio" and type the comune (pick it from the suggestions). "Continua".
2. **Office.** A table of offices with their first free date. Select one, "Continua".
3. **Date and time.** Free days are the ones you can click in the calendar; each time shows "posti : N". **Picking a time holds it for 15 minutes**: fill the rest at once, don't stop to ask.
4. **Details.** Eye colour, height, marital status, address and house number, email and phone (already filled), ID document type and number. Then two questions: **"Ha Figli Minori"** and **"Motivi Ostativi alla Richiesta del Passaporto"** (a court order, a conviction or unpaid child support that stops them from having one). These are the user's own declarations: the guard refuses them even when the user told you the answer. Fill in everything else, then call browser_ask_user_to_act: ask them to answer those two questions and press "Continua". You go on by yourself once the page moves.
5. **Parents.** Only for a minor; skipped otherwise.
6. **Collection.** "Ritiro presso Ufficio Passaporti" (an email says when it is ready) or "Spedizione con le Poste Italiane" (paid; recipient and address).
   The last button, **"Salva Appuntamento", books.** There is no summary page before it. The guard refuses it: tell the user the office, the day and the time, then call browser_ask_user_to_act so they can press "Salva Appuntamento" themselves. A privacy notice may follow; accepting it is part of the booking, so they accept it in the same view.

## On the way

- Don't go back to step 1 with "Indietro" to change where: the site answered "url non autorizzata". Open the wizard again from "Nuova richiesta" instead.
- After booking, the Polizia emails the filled-in application form (modulo 308) and what to bring.
