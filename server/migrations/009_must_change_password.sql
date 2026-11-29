-- Migration 009 : mot de passe à changer (étape U7, aller-retour 2).
--
-- Un compte créé ou réinitialisé par un collègue (« Réglages › Comptes ») reçoit un mot de passe
-- temporaire, connu de ce collègue : il doit le changer à sa connexion suivante. Tant que
-- must_change_password vaut 1, seule la page « Mon compte » (changement du mot de passe) et la
-- déconnexion sont accessibles (server/web.js). Le changement remet l'indicateur à 0.
-- Les comptes existants, le premier compte de l'assistant et ceux de user-add : 0.
-- ADD COLUMN ne reconstruit pas la table : contraintes, clés étrangères et sessions inchangées.
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1));
