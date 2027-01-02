'use strict';

// Neuigkeiten (neueste oben) und Hilfe-Themen fürs Panel.
// Neuer Eintrag in NEUIGKEITEN = neue id -> das Fenster "Neu" geht nach dem Update einmal auf.
const NEUIGKEITEN = [
  {
    "id": "2027-01-02-farben",
    "datum": "02.01.2027",
    "titel": "Items wie im Spiel, Shulker-Inhalt am Handy",
    "punkte": [
      {
        "text": "Namen, Lore und Verzauberungen haben jetzt **die Farben wie im Spiel** – auch eigene Verzauberungen vom Server (z. B. gelb oder lila). Flüche sind rot."
      },
      {
        "text": "**Am Handy:** Tippst du eine Shulker-Kiste an, siehst du darunter den **ganzen Inhalt als Raster** mit Zusammenfassung. Tippst du ein Item darin an, stehen Name und Verzauberungen darunter."
      }
    ]
  },
  {
    "id": "2026-12-31-verzauberungen",
    "datum": "31.12.2026",
    "titel": "Verzauberungen, Glint und Item an der Maus",
    "punkte": [
      {
        "text": "Am **PC** fährst du in der **Steuerung** einfach mit der Maus über ein verzaubertes Item und siehst **alle Verzauberungen mit Stufe** – wie im Spiel (z. B. „Schärfe V“, Flüche in Rot). Auch bei verzauberten Büchern."
      },
      {
        "text": "Verzauberte Items haben eine **lila schimmernde Kachel** – im Inventar, in Kisten und Menüs wie dem Auktionshaus."
      },
      {
        "text": "**Am Handy:** Item antippen = auswählen. Darunter erscheint eine Box mit Name, Anzahl, Verzauberungen (und Shulker-Inhalt) und den Knöpfen **Linksklick**, **Rechtsklick**, **Rüber/Schnell** und **Abbrechen**. Hast du schon ein Item auf dem Finger, legt Antippen es direkt ab."
      },
      {
        "text": "Klickst du ein Item an, **hängt es sofort an deiner Maus**, bis du es ablegst. In Server-Menüs (z. B. Auktionshaus), die Klicks nicht zulassen, springt es – wie im Spiel – gleich wieder zurück."
      }
    ]
  },
  {
    "id": "2026-12-27-gestoppt",
    "datum": "27.12.2026",
    "titel": "Gestoppte Bots bleiben aus",
    "punkte": [
      {
        "text": "Bots, die du stoppst (einzeln, mit ■ an der Reihe oder „Alle stoppen“), bleiben jetzt auch nach einem **Neustart oder Update** des Panels aus – bis du sie wieder startest. Vorher sind beim Hochfahren immer alle angegangen."
      }
    ]
  },
  {
    "id": "2026-12-27-app",
    "datum": "27.12.2026",
    "titel": "Neues Aussehen: aufgeräumt wie eine App",
    "punkte": [
      {
        "text": "Oben stehen nur noch der Titel und deine Server mit den Online-Zahlen. Alles andere steckt im **☰-Menü** rechts oben."
      },
      {
        "text": "**Module ausblenden:** Mit dem 👁 oben an jedem Modul. Wieder einblenden über ☰ → „Ausgeblendete Module“."
      },
      {
        "text": "**Eigenes Fenster:** Mit ↗ öffnest du ein Modul allein in einem neuen Fenster, z.B. auf dem zweiten Bildschirm. Fenster zu = Modul ist wieder im Panel."
      },
      {
        "text": "**Steuerung aufteilen:** „Aufteilen“ in der Steuerung macht Bot-Werte und Inventar zu eigenen Modulen – „Zusammenfügen“ holt sie zurück."
      },
      {
        "text": "**Reihen als Modul:** Mit ⧉ an einer Reihe wird sie zu einer eigenen Karte, die du z.B. neben andere Listen stellst."
      }
    ]
  },
  {
    "id": "2026-12-24-fixes",
    "datum": "24.12.2026",
    "titel": "Chat und Discord aufgeräumt",
    "punkte": [
      {
        "text": "Die persönlichen Server-Ansagen („Hey .Name, …“) werden jetzt auch bei Bedrock-Accounts mit Punkt im Namen ausgeblendet."
      },
      {
        "text": "In Discord gibt es nur noch **eine** Status-Nachricht, die sich immer aktualisiert. Alte Kopien löscht das Panel beim Start."
      }
    ]
  },
  {
    "id": "2026-12-24-hilfe",
    "datum": "24.12.2026",
    "titel": "Neu-Fenster und Hilfe",
    "punkte": [
      {
        "text": "**📰 Neu** zeigt, was sich geändert hat. Nach jedem Update geht das Fenster einmal von selbst auf."
      },
      {
        "text": "**❓ Hilfe** erklärt alle Funktionen mit Bildern – Themen zum Aufklappen und mit Suche."
      }
    ]
  },
  {
    "id": "2026-12-24-reihen",
    "datum": "24.12.2026",
    "titel": "Reihen, Sortieren und „Alle starten“",
    "punkte": [
      {
        "text": "**Eigene Reihen:** Mit „＋ Reihe“ legst du Gruppen an (z.B. „Meine“, „Freund“). Jeder Benutzer hat seine eigenen."
      },
      {
        "text": "**Ziehen & Ablegen:** Accounts am Griff ⠿ verschieben – auch in andere Reihen, auch mit dem Finger."
      },
      {
        "text": "**Alle starten/stoppen** lässt Accounts aus, die ein anderer Benutzer angelegt hat. Mit ⚡/⊘ am Account oder an der Reihe stellst du das selbst ein."
      },
      {
        "text": "**Server löschen** geht immer: Accounts darauf stehen dann auf „Kein Server“ und bleiben aus, bis du einen neuen wählst."
      },
      {
        "text": "**Chat:** Vorschläge beim Tippen von /befehlen, Verlauf mit Pfeil hoch/runter und dem 🕘-Knopf."
      }
    ]
  },
  {
    "id": "2026-12-24-bedrock",
    "datum": "24.12.2026",
    "titel": "Bedrock-Accounts steuern",
    "punkte": [
      {
        "text": "Bedrock-Accounts können jetzt **laufen, springen, schleichen, abbauen** und **Blöcke/Items benutzen** – mit derselben Physik wie Java-Bots."
      },
      {
        "text": "Hotbar-Wechsel kickt nicht mehr mit „Invalid packet received!“."
      },
      {
        "text": "Tab-Vervollständigung funktioniert auch mit Bedrock-Accounts."
      }
    ]
  },
  {
    "id": "2026-12-23",
    "datum": "23.12.2026",
    "titel": "Bedrock stabiler, Installation einfacher",
    "punkte": [
      {
        "text": "Bedrock-Bots lesen nur noch die Pakete, die sie brauchen – weniger CPU und keine Lesefehler mehr bei neuen Versionen."
      },
      {
        "text": "NetherNet (Bedrock 1.26.60+) braucht deutlich weniger Rechenzeit und reißt seltener ab."
      },
      {
        "text": "Installation klappt auch mit dem alten npm 9 von Linux Mint/Ubuntu."
      },
      {
        "text": "Bedrock-Anmeldung bricht unter Node 18 nicht mehr mit „terminated“ ab."
      }
    ]
  },
  {
    "id": "2026-12-frueher",
    "datum": "Dezember 2026",
    "titel": "Davor dazugekommen",
    "punkte": [
      {
        "text": "**Bedrock-Accounts** über Geyser, mit „＋ Bedrock“ auch mit der Anmeldung eines Java-Accounts."
      },
      {
        "text": "**Sparmodus** für schwache PCs und Fernsteuerung."
      },
      {
        "text": "Chat-Wechsel zwischen Accounts ohne Hänger."
      },
      {
        "text": "Online-Anzeige oben getrennt pro Server."
      },
      {
        "text": "Shulker-Vorschau, Kartenbilder, Item-Infos im Chat beim Drüberfahren und echte Spielerköpfe."
      }
    ]
  }
];

const HILFE = [
  {
    "id": "start",
    "icon": "🚀",
    "titel": "Erste Schritte",
    "text": "So bekommst du deinen ersten Bot online:\n\n- Öffne **☰ → ⚙️ Verwaltung** und trag bei **Account hinzufügen** den Minecraft-Namen ein. Wähle Java oder Bedrock und den Server.\n- Klick auf **▶ Start** beim Account.\n- Oben erscheint ein **Microsoft-Login-Code** (auch in Discord). Klick auf den Link, melde dich mit dem Microsoft-Konto **dieses** Accounts an – fertig.\n\nDer Login wird gespeichert, danach braucht der Account keinen Code mehr.\n\n{{bild:hinzufuegen.jpg|Account hinzufügen (in der Verwaltung)}}\n\nGibt es noch keinen Server, legst du ihn zuerst unter **Server verwalten** an."
  },
  {
    "id": "accounts",
    "icon": "👤",
    "titel": "Accounts: Start, Stopp und Einstellungen",
    "text": "Jeder Account hat eine Karte mit seinem Server, Status und Knöpfen.\n\n{{bild:account.jpg|Ein Account, der gerade online ist}}\n\n- **▶ Start / ■ Stopp** – Bot starten oder stoppen. Fliegt er raus, verbindet er sich von selbst neu.\n- **Primär** – über diesen Account laufen Chat und Steuerung standardmäßig.\n- **Auto-Text** – Nachrichten oder /befehle, die nach jedem Join automatisch gesendet werden (mit Wartezeit und optionalem Zufall).\n- **⏱ Zeitplan** – Bot nur zu bestimmten Uhrzeiten online.\n- **✎** – umbenennen (der Login bleibt erhalten).\n- **✕** – Account entfernen.\n- **Auch auf anderem Server joinen** – derselbe Account zusätzlich auf einem weiteren Server.\n- **＋ Bedrock** – einen Bedrock-Account mit derselben Microsoft-Anmeldung anlegen (kein neuer Code).\n\nDie Leiste unter dem Status zeigt, wie lange der Bot schon online ist."
  },
  {
    "id": "reihen",
    "icon": "🗂️",
    "titel": "Reihen und Sortieren",
    "text": "Mit Reihen hältst du Ordnung, z.B. eine Reihe für deine Accounts und eine für die deines Freundes.\n\n{{bild:reihen.jpg|Zwei Reihen mit ihren Knöpfen}}\n\n- **＋ Reihe** (oben bei den Accounts) legt eine neue Reihe an.\n- **⠿ ziehen** – Accounts an dem Griff links neben dem Namen verschieben: umsortieren oder in eine andere Reihe ziehen. Geht mit Maus und Finger.\n- In der Reihe: **▶ / ■** startet bzw. stoppt alle Accounts darin, **▲ ▼** verschiebt die Reihe, **✎** benennt sie um, **✕** löscht sie (die Accounts bleiben und landen unter „Ohne Reihe“).\n- Ein Klick auf den Namen klappt die Reihe ein oder aus.\n- **⧉** macht die Reihe zu einem **eigenen Modul**: eine eigene Karte, die du frei hinstellst – z.B. „Meine“ und „Freund“ nebeneinander. „⧉ Zurück in die Liste“ holt sie wieder in die Accounts-Karte.\n\n{{bild:ziehen.jpg|Beim Ziehen zeigt die blaue Linie, wo der Account landet}}\n\nJeder Panel-Benutzer hat **seine eigenen** Reihen und seine eigene Reihenfolge."
  },
  {
    "id": "alle",
    "icon": "⚡",
    "titel": "„Alle starten / Alle stoppen“ und Ausnahmen",
    "text": "**Alle starten** startet deine Accounts nacheinander, in der Reihenfolge, wie du sie siehst. **Alle stoppen** stoppt sie.\n\nDabei werden Accounts **ausgelassen**:\n\n- die ein **anderer Benutzer angelegt** hat (sie zeigen ein Schild „von …“),\n- bei denen du am Account **⊘** eingestellt hast,\n- die in einer Reihe mit **⊘** liegen.\n\nDer Knopf **⚡ / ⊘** schaltet um: ⚡ = macht mit, ⊘ = wird ausgelassen. Ein Schalter am Account geht vor dem der Reihe.\n\n**Nach einem Neustart oder Update** des Panels gehen alle Bots wieder an – außer denen, die du gestoppt hast (einzeln, mit ■ an der Reihe oder mit „Alle stoppen“). Die bleiben aus, bis du sie wieder startest.\n\nEinzeln starten und stoppen kannst du trotzdem jeden Account, den du siehst. Nach dem Klick steht kurz da, wie viele gestartet und wie viele ausgelassen wurden."
  },
  {
    "id": "chat",
    "icon": "💬",
    "titel": "Chat, Vorschläge und Verlauf",
    "text": "Rechts siehst du den Ingame-Chat und kannst über einen Account schreiben.\n\n{{bild:chat.jpg|Beim Tippen von / erscheinen passende Befehle}}\n\n- Account unten links wählen, Nachricht oder **/befehl** eintippen, **Enter**.\n- **Vorschläge:** Sobald du mit / anfängst, zeigt das Panel passende Befehle und Werte – antippen oder **Tab** übernimmt sie. Ohne / vervollständigt Tab Spielernamen.\n- **Verlauf:** Mit **Pfeil hoch/runter** holst du frühere Nachrichten zurück. Der Knopf **🕘** zeigt sie als Liste (praktisch am Handy).\n\n{{bild:verlauf.jpg|Deine letzten Nachrichten zum Antippen}}\n\n- Oben: Server wählen, im Verlauf suchen, **🎨** Serverfarben an/aus, **⬇** Verlauf herunterladen.\n- Fährst du über Items im Chat, siehst du ihre Infos."
  },
  {
    "id": "steuerung",
    "icon": "🎮",
    "titel": "Steuerung: Laufen, Klicken, Inventar",
    "text": "In der Karte **Steuerung** bewegst du einen Bot wie im Spiel.\n\n{{bild:steuerung.jpg|Steuerung mit Werten, Inventar und Tasten}}\n\n- **W A S D** laufen, **⤒** springen, **Schleichen**, **Absteigen**.\n- **Linksklick** baut den Block ab, auf den der Bot schaut. **Rechtsklick** benutzt einen Block (Kiste, Tür, Knopf) oder das Item in der Hand.\n- **1–9** wählt den Hotbar-Platz, **Drop / Drop Stack** wirft das Item in der Hand weg.\n- **Inventar:** Klick nimmt/legt ab, Rechtsklick halbiert, Shift+Klick verschiebt schnell. Auf das rote Feld ziehen wirft weg. Mit dem Crafting-Feld kannst du craften.\n- Fährst du über eine Shulkerkiste, siehst du ihren Inhalt, Karten zeigen ihr Bild.\n\n**Aufteilen:** Der Knopf „Aufteilen“ neben dem Titel macht **Bot-Werte** und **Inventar** zu eigenen Modulen, die du frei hinstellen kannst. „Zusammenfügen“ holt sie wieder in die Steuerung.\n\nDas klappt mit Java- und Bedrock-Accounts. Bei Bedrock fehlt nur das Angreifen von Mobs/Spielern."
  },
  {
    "id": "bedrock",
    "icon": "🟩",
    "titel": "Bedrock-Accounts",
    "text": "Bedrock-Accounts verbinden sich über **Geyser** auf Java-Server.\n\n- **Neuer Bedrock-Account:** In „Account hinzufügen“ **Bedrock-Account** wählen. Dem Microsoft-Konto muss die Bedrock Edition gehören.\n- **＋ Bedrock** beim Java-Account: nutzt dieselbe Anmeldung, es kommt kein neuer Code. Der Account heißt erst „Name_BE“ und wird nach dem ersten Join automatisch so umbenannt, wie der Server ihn nennt (meist mit Punkt davor, z.B. „.Name“).\n- **Bedrock-Port:** Unter Server verwalten (Standard 19132).\n- Neue Bedrock-Versionen verbinden sich über **NetherNet** – das Panel erkennt das selbst.\n\n**Achtung:** Manche Server verknüpfen Java- und Bedrock-Konto zu einem Spieler. Dann kann nur einer gleichzeitig online sein, der andere bekommt „duplicate_login“."
  },
  {
    "id": "server",
    "icon": "🌐",
    "titel": "Server verwalten",
    "text": "Unter **☰ → ⚙️ Verwaltung → Server verwalten** legst du die Minecraft-Server an.\n\n{{bild:server.jpg|Server mit Bedrock-Port}}\n\n- Anzeigename, Adresse und Port eintragen, **＋**. Port leer = Standard.\n- **Bedrock-Port** stellst du direkt beim Server ein.\n- **Löschen** geht immer, auch wenn Accounts darauf sind: Die werden gestoppt und stehen auf **„Kein Server“**. Sie starten dann nicht mehr, bis du beim Account unter **Server wählen** einen neuen aussuchst.\n- Oben in der Kopfzeile siehst du pro Server, wie viele deiner Bots online sind."
  },
  {
    "id": "benutzer",
    "icon": "👥",
    "titel": "Benutzer, Rechte und Protokoll",
    "text": "Admins können weiteren Personen Zugang geben (**☰ → ⚙️ Verwaltung → Benutzer**).\n\n{{bild:benutzer.jpg|Benutzerliste mit Rechten}}\n\n- **Neuer Benutzer:** Name, Passwort und welche Accounts er sehen darf.\n- **Accounts verwalten:** darf eigene Accounts anlegen. Was er anlegt, sieht er automatisch.\n- **Protokoll:** wer wann was im Panel gemacht hat.\n- **Passwort ändern** und **Abmelden** findest du im ☰-Menü unter „Konto“."
  },
  {
    "id": "alarm",
    "icon": "🔔",
    "titel": "Stichwort-Alarm und Discord",
    "text": "**Stichwort-Alarm:** Taucht eines deiner Wörter im Chat auf (z.B. dein Name), wird die Zeile markiert und nach Discord gemeldet.\n\n{{bild:alarm.jpg|Stichwörter, Ausnahmen und Discord aufräumen}}\n\n- Ausnahmen: Zeilen mit diesem Text werden nie gemeldet. Rechtsklick auf eine markierte Zeile → „Nicht mehr melden“.\n\n**Discord** (wenn eingerichtet): Login-Codes, Kicks, Status und der Chat landen in eigenen Kanälen. Befehle:\n\n- `/status`, `/bots` – Überblick\n- `/start`, `/stop` – Bot starten/stoppen\n- `/chat` – Nachricht über einen Bot senden\n- `/move`, `/controls` – Bot bewegen\n- `/addaccount`, `/removeaccount` – Accounts verwalten\n- `/aufraeumen` – Panel-Kanäle leeren"
  },
  {
    "id": "aussehen",
    "icon": "🎨",
    "titel": "Menü, Module und Layout",
    "text": "Oben siehst du nur den Titel und deine Server mit den Online-Zahlen. Alles andere ist im **☰-Menü** rechts oben.\n\n{{bild:menue.jpg|Das ☰-Menü}}\n\n- **Panel:** Verwaltung, Hilfe und Neuigkeiten.\n- **Ansicht:** Farbschema, Schriftart, Größe aller Karten, ⚡ Sparmodus (schaltet Animationen ab – spart CPU) und Layout zurücksetzen.\n- **Ausgeblendete Module:** hier holst du ausgeblendete Module zurück.\n- **Konto:** Passwort ändern, Abmelden.\n\n**Module** (die Karten) haben oben rechts drei Knöpfe:\n\n{{bild:modul-knoepfe.jpg|↗ eigenes Fenster · 👁 ausblenden · ⠿ verschieben}}\n\n- **⠿ ziehen** verschiebt das Modul frei im Raster, auch neben andere. Die Größe änderst du an der unteren rechten Ecke, mit ▾ am Titel klappst du es ein.\n- **👁** blendet das Modul aus. Zurück geht es über ☰ → „Ausgeblendete Module“.\n- **↗** öffnet das Modul allein in einem **eigenen Fenster** – z.B. die Steuerung auf dem zweiten Bildschirm. Schließt du das Fenster, ist das Modul wieder im Panel (oder über ☰ „Zurückholen“).\n- Die Anordnung wird pro Gerät gespeichert. **Layout zurücksetzen** stellt alles auf Standard.\n- **Echte Minecraft-Texturen** (Verwaltung): zeigt im Inventar die echten Item-Bilder. Sie werden einmal von Mojang geladen und bleiben auf deinem Rechner."
  },
  {
    "id": "probleme",
    "icon": "🛠️",
    "titel": "Probleme und Lösungen",
    "text": "**Microsoft-Code abgelaufen** – einfach nochmal ▶ Start drücken, es kommt ein neuer Code.\n\n**„Woanders eingeloggt“** – du hast dich selbst mit dem Account eingeloggt. Der Bot wartet; drück ▶ Start, wenn du fertig bist.\n\n**„duplicate_login“** – derselbe Account ist woanders online (anderes Programm, anderer PC) oder Java und Bedrock sind auf dem Server verknüpft.\n\n**Bedrock: „401 Unauthorized“** – das Konto kann sich nicht bei Bedrock anmelden. Dem Konto muss die Bedrock Edition gehören; einmal im echten Minecraft Bedrock anmelden hilft oft.\n\n**Bedrock: „terminated“ oder npm-Fehler „Invalid comparator“** – Node ist zu alt. Node 22 installieren:\n`curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -` und danach `sudo apt install -y nodejs`\n\n**Panel startet nicht, Port belegt** – es läuft schon eins (z.B. unter pm2). Mit `pm2 list` nachsehen.\n\n**Update einspielen:** `git pull` im Panel-Ordner, danach `./start.sh` bzw. `pm2 restart afk-manager`."
  }
];

module.exports = { NEUIGKEITEN, HILFE };
