-- Migration 008 : réglages du site (étape U7, D-026).
--
-- Une table clé → valeur, pour une seule clé aujourd'hui : site_name, le nom du lieu affiché
-- dans la barre et sur l'accueil. Ligne absente = aucun nom (rien n'est inséré ici).
-- La liste des clés est FERMÉE par le CHECK : une clé nouvelle demande une migration, donc une
-- décision, pas une écriture au fil de l'eau.
--
-- Nettoyage du nom (une ligne, NFC, invisibles et bidi retirés, au moins un caractère visible
-- si non vide) : fait par l'application (server/settings.js, validateSiteName), comme pour les
-- noms de postes et de lecteurs. Borne de 100 : même règle et même remarque que la migration 007
-- (SQLite compte en points de code, l'application en unités UTF-16 ; filet de défense en
-- profondeur contre une écriture hors de l'interface).
--
-- Les changements sont journalisés dans audit_log (action « settings.update », avant/après).
CREATE TABLE settings (
  key    TEXT PRIMARY KEY CHECK (key IN ('site_name')),
  value  TEXT NOT NULL CHECK (length(value) <= 100)
) WITHOUT ROWID;
