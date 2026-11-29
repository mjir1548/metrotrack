// Point d'entrée de l'exécutable unique préparé par « node tools/construire.mjs --sea » (D-027).
//
// NON SIGNÉ, NON TESTÉ : Smart App Control bloque tout .exe non signé sur le PC de développement
// (la signature est l'étape U9). Ce fichier n'est utilisé que DANS l'exécutable : il y est placé à
// la racine du système de fichiers virtuel (option useVfs de Node), à côté de server/, web/ et
// tools/. Les chemins ci-dessous sont donc relatifs à cette racine, pas au dossier tools/ du dépôt.
//
// Un seul exécutable joue deux rôles :
//   - le lanceur (tools/lanceur-app.mjs), quand on l'ouvre (avec ses options éventuelles) ;
//   - le serveur, quand le lanceur le relance avec « <...>/server/main.js app » (ensureServer).
// Dans un exécutable unique, Node répète le chemin de l'exécutable en process.argv[1] : les
// arguments donnés commencent donc en process.argv[2], comme avec « node script ».

const [, , first, second] = process.argv;
if (typeof first === 'string' && /[\\/]server[\\/]main\.js$/i.test(first) && second === 'app') {
  // server/main.js lit sa commande en process.argv[2] : on retire la répétition de l'exécutable.
  process.argv.splice(1, 1);
  await import('./server/main.js');
} else {
  const { main } = await import('./tools/lanceur-app.mjs');
  await main();
}
