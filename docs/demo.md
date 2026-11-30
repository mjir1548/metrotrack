# Déroulé d'une démonstration de MetroTrack (≈ 10 minutes)

La démo tourne sur ce PC, séparée de la vraie installation : serveur `dev/demo`, port 18443.
Le compte est `demo` ; son mot de passe est dans `dev/demo/identifiants.txt` (jamais versionné).

## Version installée (icône MetroTrack du Bureau)

Les mêmes données ont été chargées dans MetroTrack installé (`node tools/demo-scenario.mjs --installation`,
copie de sécurité `%LOCALAPPDATA%\MetroTrack\metrotrack-avant-scenario-<date>.db`) : il suffit d'ouvrir
l'icône **MetroTrack** du Bureau et de se connecter avec son compte.
Passages en direct sans console : double-cliquer sur l'icône **MetroTrack - démo en direct** du Bureau
(un passage toutes les 15 s ; fermer sa fenêtre réduite dans la barre des tâches pour arrêter).

## Avant la démo (version de développement, port 18443)

1. Lancer la démo : raccourci, ou `node tools/lanceur.mjs` (ouvre la fenêtre MetroTrack de démo).
2. Ouvrir une console à côté et lancer `node tools/demo-direct.mjs` : c'est elle qui joue le rôle
   des boîtiers NFC. **Entrée** = un objet passe devant un lecteur, **i** = une puce neuve inconnue,
   **q** = quitter. (`--auto 15` : un passage toutes les 15 s, pour une démo qui tourne seule.)
3. Disposer les deux fenêtres côte à côte : la console à gauche, MetroTrack à droite.

Contenu de la démo (préparé par `node tools/demo-scenario.mjs`, une seule fois) : le site
« Laboratoire d'essais — site de démonstration », 7 postes équipés chacun d'un lecteur, 25 objets,
deux semaines de passages (16 → 27 novembre), quelques fiches modifiées, une localisation
corrigée à la main, deux puces inconnues en attente.

## L'histoire à raconter

1. **Le principe (1 min)** — Chaque objet porte une puce NFC ; chaque poste a un petit boîtier. On
   passe l'objet devant le boîtier en arrivant au poste. MetroTrack sait donc toujours où est
   chaque objet, sans saisie.
2. **L'accueil (1 min)** — Les derniers mouvements, les puces inconnues, l'état des lecteurs.
3. **« Où est… ? » (2 min)** — Taper « oscillo », « fluke » ou « peli » dans la recherche : l'objet,
   son poste actuel et depuis quand. Exemple parlant : l'*Analyseur de spectre* et sa *Caisse Peli*
   sont au *Quai d'expédition* depuis le 24 novembre : partis en chantier, pas revenus.
4. **Le direct (2 min)** — Ouvrir l'accueil ou une fiche, puis appuyer sur **Entrée** dans la
   console : le mouvement apparaît tout seul à l'écran, sans recharger la page. C'est exactement ce
   qui se passera avec les vrais boîtiers.
5. **Une fiche (2 min)** — Ouvrir *Multimètre Fluke 87V* : propriétés libres (marque, n° de série…),
   notes, historique des déplacements et des modifications (renommé le 20 novembre).
   Ouvrir *Niveau laser* : localisation **corrigée à la main** (retrouvé au bureau d'études sans y
   avoir été scanné) — on peut toujours rectifier.
6. **Nouvel objet (1 min)** — Appuyer sur **i** : une puce neuve est scannée. Dans « Puces
   inconnues », créer la fiche en deux clics, ou rattacher la puce à une fiche existante
   (*Escabeau 3 marches*, enregistré sans puce, attend la sienne).
7. **Postes et lecteurs (1 min)** — La liste des postes, les objets présents à chacun, les lecteurs
   et leur dernier passage.

## Ce qui viendra ensuite (à dire si la question se pose)

- Les boîtiers définitifs communiqueront par radio vers un boîtier central ; aujourd'hui le
  prototype fonctionne en Wi-Fi. Rien ne change à l'écran.
- MetroTrack s'installe sur un PC du site, sans Internet ; les autres PC le consulteront depuis le
  réseau local.

## Remettre la démo à zéro

`node tools/demo-scenario.mjs` a fait une copie de la base avant d'agir
(`dev/demo/data/demo-avant-scenario-<date>.db`). Pour repartir de zéro : arrêter la démo
(`node tools/lanceur.mjs --arreter`), remettre cette copie à la place de `demo.db` (supprimer
`demo.db-wal` et `demo.db-shm`), puis relancer le scénario.
