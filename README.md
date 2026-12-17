# ez-flow

Mod Claude Code : un panneau qui mène un hotfix ou une release gitflow de bout en bout (tag, merges, MR, changelogs,
tickets Jira) d'un seul trait après « Lancer », avec une barre de progression ; il attend le pipeline de la MR avant
de livrer et ne s'arrête que sur un conflit ou une erreur.

![ez-flow : formulaire (parcours, tag, MR cochées, résumé), parcours d'une traite avec sa barre de progression, conflit à confier à Claude, attente du pipeline, puis écran de fin avec le changelog métier, avec des données fictives](assets/ez-flow.gif)

Trois parcours :

| Parcours | Part de | Arrive sur |
|---|---|---|
| 🔥 Hotfix → production | `main` | `main` et `develop`, tag posé, branche supprimée |
| 🚀 Release → production | `develop` | `main` et `develop`, tag posé, branche supprimée |
| 👷 Release → preprod | une branche de preprod | la branche de preprod, tag `-rcN` ; jamais mergée vers `main` ni `develop`, jamais supprimée |

## Prérequis

| Service | Nécessaire pour | Mise en place |
|---|---|---|
| `git` | tout le panneau | un clone du dépôt, avec le remote `origin` |
| [`glab`](https://gitlab.com/gitlab-org/cli) | MR, droits, suppression des branches | `glab auth login --hostname <votre GitLab>` |
| Connecteur Atlassian | étape Jira | connecté dans Claude Code (`/mcp`) ; serveur et site détectés si les options sont vides |

Sans connecteur Atlassian, le parcours n'a pas d'étape Jira.

## Installation

Depuis la marketplace [claude-mods](https://github.com/TristanEvano/claude-mods) (dépôts privés : votre compte GitHub
doit y avoir accès) :

```bash
claude plugin marketplace add https://github.com/TristanEvano/claude-mods
claude plugin install ez-flow@claude-mods --scope user
```

## Options (`/plugin configure ez-flow@claude-mods`)

| Option | Défaut | Rôle |
|---|---|---|
| Hôte GitLab | vide | hôte du dépôt ; vide : celui que glab utilise |
| Branche de production | `main` | reçoit les hotfix et les releases |
| Branche de développement | `develop` | d'où partent les releases |
| Préfixe des branches de hotfix | `hotfix/` | `hotfix/1.2.3` |
| Préfixe des branches de release | `release/` | `release/1.3.0` |
| Branches de preprod | vide | `branche=libellé` séparés par des virgules ; le libellé devient un label GitLab posé sur les MR. Vide : parcours preprod désactivé |
| Modèle de description des MR | vide | chemin du modèle dans le dépôt ; vide : celui de `.gitlab/merge_request_templates/` s'il existe |
| Serveur MCP Atlassian | vide | nom du connecteur ; vide : le premier connecteur connecté qui expose Jira |
| Site Jira | vide | hôte Jira Cloud ; vide : le premier site du connecteur |
| État Jira après production | `Terminé` | état, ou suite d'états séparés par `>`, des tickets livrés en production ; absent du workflow, l'état fermé de celui-ci (Fermé, Clos…) le remplace |
| État Jira après preprod | `A recetter` | même chose pour la preprod |

Les états Jira sont des noms de statut. Un ticket n'est jamais reculé : un ticket déjà terminé reste tel quel. Sans
transition directe vers un état, ez-flow suit le plus court chemin que les derniers tickets du projet arrivés à cet
état ont pris (lu dans leur historique, sans passer par un état terminé). Un ticket qui ne peut pas être déplacé
n'arrête pas le parcours : il est signalé dans une notification et sur l'écran de fin.

### Options d'un dépôt

Les options valent pour tous les dépôts. Pour en changer certaines dans un dépôt, écrivez-les dans
`.git/claude-mods/ez-flow.json` de son clone : jamais versionné, commun au clone et à ses worktrees. Les clés sont
les noms des options (`gitlabHost`, `mainBranch`, `developBranch`, `hotfixPrefix`, `releasePrefix`, `preprods`,
`mrTemplate`, `atlassianServer`, `jiraSite`, `prodStatus`, `preprodStatus`), les valeurs du texte écrit comme dans
`/plugin configure`. Une option absente du fichier garde sa valeur globale ; un fichier illisible est ignoré. Lu à
l'ouverture du panneau, une fois par session.

```json
{ "preprods": "feature/deploy-preprod=In testing - Preprod", "preprodStatus": "A recetter" }
```

## Utilisation

`/ez-flow` ouvre le panneau (il ne s'ouvre pas seul) sur un formulaire d'un seul écran, chaque champ recalculé
d'après ceux du dessus :

1. **Parcours** : hotfix (présélectionné), release ou preprod ; **Preprod** : la branche de preprod, en preprod seulement.
2. **Tag** : proposé d'après les tags d'`origin` (patch pour un hotfix, mineure pour une release, `-rcN` en preprod),
   reproposé à chaque changement de parcours, modifiable ; un tag déjà existant est refusé.
3. **MR** : en hotfix et en release, les MR ouvertes, approuvées et mergeables (pipeline et fils de discussion compris,
   si le projet GitLab les exige pour merger), hors brouillon ; en preprod, toutes les MR ouvertes, brouillons compris,
   sans approbation ni statut de merge exigés. Leur cible ne compte pas. À cocher (filtre par titre, branche ou
   ticket). Les MR venant d'un fork ne sont jamais proposées, ni celles qui partent de `main`, `develop` ou d'une
   branche de preprod ; en hotfix et en release, ni celles qui partent d'une branche de hotfix ou de release (ez-flow
   supprime la branche source d'une MR mergée).
4. **Résumé** (branche, tag, MR, état Jira, label), puis **Lancer** (grisé tant qu'un champ est en erreur ou en chargement).
   Une MR cochée qui emporterait en production des commits d'une autre branche (partie de `develop` pour un hotfix, par
   exemple) est signalée avec leur nombre (« ⚠️ embarque 3 commits de develop absents de main ») ; **Lancer** reste possible.
5. **Déroulé automatique** : après **Lancer**, les étapes s'enchaînent seules jusqu'à la fin ou au premier arrêt. Une
   barre de progression dit l'action en cours (**Merge de !15**, **En attente du pipeline**, **Tag 3.12.3**…) et le
   nombre d'étapes faites ; dessous, le lien de la MR du parcours dès qu'elle existe. Les étapes sont regroupées
   (Préparation, MR, Livraison, Suivi) : un groupe fini tient sur une ligne `✓`, un groupe à venir sur une ligne `○`,
   le groupe en cours montre ses étapes.
6. **Arrêts** : un conflit, une étape en échec (détail affiché sous elle) ou un changelog que Claude n'a pas rédigé
   arrêtent le déroulé ; la barre affiche `Arrêté : <étape>`. **Reprendre** relance le déroulé depuis l'étape arrêtée
   (et la rédaction du changelog s'il manque). **Abandonner** (deux appuis) reste disponible à tout moment, sauf
   pendant qu'une étape s'exécute.

Étapes d'un hotfix ou d'une release vers la production : vérifier `main`, `develop`, le tag et les droits de push ;
créer la branche ; merger chaque MR dans la branche (la MR est redirigée vers elle, puis sa branche source supprimée
une fois la MR mergée) ; rédiger les changelogs technique et métier ; créer la MR de la branche ; attendre son pipeline ; merger
dans `main` ; poser le tag ; merger dans `develop` ; supprimer la branche ; passer les tickets à l'état visé.

### Attente du pipeline (production)

Après la création de la MR de la branche vers `main`, ez-flow lit le pipeline de tête de cette MR (`head_pipeline`),
puis le relit toutes les 30 secondes, sans bloquer le panneau (**Abandonner** reste utilisable, **Vérifier** le
relit tout de suite). Seul compte un pipeline lancé sur le commit de tête de la MR : un pipeline de branche créé
avant la MR, ou un pipeline sur un commit plus ancien, est ignoré, comme s'il n'y avait pas de pipeline.

| Statut du pipeline | Suite |
|---|---|
| `success`, `skipped`, `manual` | le déroulé continue (merge dans `main`) |
| `failed`, `canceled` | arrêt, avec le statut et le lien du pipeline ; **Reprendre** le relit |
| `created`, `waiting_for_resource`, `preparing`, `pending`, `running`, `scheduled` | attente ; le statut lu et le lien du pipeline s'affichent sous la barre |
| aucun pipeline | attente, au plus 5 minutes après la création de la MR ; passé ce délai, le dépôt est considéré sans CI et le déroulé continue |

Le commit validé par le pipeline est retenu : si `origin/<branche>` a reçu des commits depuis, le merge dans `main`
est refusé (« <branche> a reçu des commits après le pipeline : Reprendre relira le pipeline ») et **Reprendre**
revient à l'attente du pipeline, sans merger.

Pas d'attente de pipeline en preprod : la MR de preprod est un brouillon vers `develop`, jamais mergée par ez-flow.

En preprod : préparer la branche et sa MR vers `develop` ; merger chaque MR (label posé, ni redirection ni
suppression) ; rédiger les changelogs technique et métier et les mettre dans la description de la MR de preprod
sous `## <tag>`, à la place des sections des tags précédents (le texte écrit au-dessus est gardé) ; poser le tag ;
passer les tickets à l'état visé.

À la fin : tag, lien de la MR, branches, tickets déplacés, inchangés ou non déplacés (avec la raison), et le **changelog métier**, avec
**Copier**.

### Votre copie de travail n'est pas touchée

Tout se passe dans un worktree temporaire placé sous `.git/ez-flow/<tag>`, en HEAD détaché : le mod ne crée, ne
modifie ni ne supprime aucune branche locale, et pousse chaque étape vers la branche distante par une refspec
explicite. Depuis votre copie, il ne fait que `fetch` (branches sans tags, puis les tags d'`origin` copiés sous
`refs/ez-flow/tags/` : vos tags locaux ne sont jamais écrasés), des lectures (`for-each-ref`, `rev-parse`, `show`)
et l'ajout ou le retrait du worktree.

### Changelogs

Deux changelogs, rédigés par Claude hors de la conversation pendant le déroulé, et tous deux mis dans la description
de la MR qui porte le tag :

- le **technique** : le format du modèle de MR du dépôt, sans rien de plus (une ligne par MR avec son ticket et son
  lien, puis les commandes à jouer de toutes les MR, sans doublon) ; les descriptions des MR n'y sont pas recopiées ;
- le **métier**, sous « Changelog métier », dans un bloc de code que GitLab propose de copier : très court, en deux
  sections, « Évolutions et corrections fonctionnelles » et « Corrections et mises à jour techniques », sans lien,
  branche ni commande. L'écran de fin l'affiche aussi, avec **Copier**.

Si Claude ne rédige pas l'un des deux, l'étape s'arrête et **Reprendre** le redemande.

### Conflits

Un merge en conflit arrête l'étape et liste les fichiers. **🤖 Corriger le conflit avec Claude** lui demande, dans la
conversation, de résoudre le conflit dans le worktree et d'indexer les fichiers, sans commiter ni pousser.
**Reprendre** commite le merge et le pousse, une fois tous les conflits résolus. Comme les autres merges d'ez-flow, ce
commit ne lance pas les hooks git du dépôt : c'est le pipeline qui contrôle le code. Si le push qui suit est refusé (`origin` a avancé), **Reprendre** relit
la branche et refait le merge, conflit compris.

### Reprise

La progression est enregistrée avant et après chaque étape : après un redémarrage, `/ez-flow` rouvre le parcours sur
l'étape où il s'était arrêté, à l'arrêt, avec **Reprendre** : il ne repart pas seul. Seule exception, un parcours
qui attendait son pipeline est rechargé dès le démarrage de la session, même panneau fermé ou caché : il relit son
pipeline et reprend seul. **Abandonner** (deux appuis) efface le parcours enregistré et retire le worktree, sans
défaire ce qui a déjà été poussé. Au second appui, un message liste ce qui reste à nettoyer : la branche du parcours
sur `origin` et les MR redirigées vers elle.

## Pour les autres mods

ez-flow prête `$.ezflow` (types dans `types/index.d.ts`) : `isPaneShown()` dit si son panneau est affiché,
`closePane()` le ferme. Pour l'ouvrir, lancer `/ez-flow` (`$.command.run({ command: 'ez-flow' })`), qui le remplit
avec le parcours en cours. Le bouton `🚢` de [session-manager](https://github.com/TristanEvano/session-manager)
s'en sert.

## Limites connues

- Une branche protégée par une règle au nom exact et par un joker plus permissif est jugée d'après la règle au nom
  exact.
- Chaque merge et la pose du tag relisent d'abord leurs branches sur `origin` : un push d'un tiers arrivé juste après
  fait refuser le push de l'étape, que **Reprendre** rejoue sur l'état à jour.
- Une branche supprimée d'`origin` (par exemple la branche du parcours, mergée dans GitLab avec « Delete source
  branch ») n'est pas relue : sa dernière ref connue sert ; sans elle, l'étape demande de la recréer ou d'abandonner.
- Une MR qui a changé depuis le lancement (nouveau commit, fermée ; en prod, aussi repassée en brouillon ou plus approuvée) arrête son
  étape ; un nouveau commit est mergé à l'appui suivant, une fois la MR vérifiée.
- Un tag abandonné ne se relance pas tant que sa branche existe sur `origin` ; au second appui sur **Abandonner**, un
  message liste la branche et les MR redirigées à nettoyer.
- L'étape de vérification contrôle que `origin/main` et `origin/develop` existent ; tout part de leur état distant
  après le `fetch`.
- Seul le pipeline de tête de la MR compte : un pipeline relancé à la main après un échec est pris en compte à la
  lecture suivante (ou sur **Reprendre**). Une erreur de lecture de la MR côté GitLab arrête l'étape.
- Un dépôt dont la CI met plus de 5 minutes à créer le pipeline d'une MR est pris pour un dépôt sans CI : le déroulé
  continue sans attendre.
- Un parcours commencé avant la version 1.6 n'a pas d'étape d'attente du pipeline et se termine sans elle.

## Développement

```bash
claude plugin validate .
claude plugin test .
```
