# ez-flow

Mod Claude Code : un panneau qui mène un hotfix ou une release gitflow de bout en bout (tag, merges, MR, changelogs,
tickets Jira), une étape par appui sur un bouton.

![ez-flow : choix du hotfix, tag proposé, MR cochées, récapitulatif, étapes avec un conflit à confier à Claude, changelog technique, puis écran de fin avec le changelog métier, avec des données fictives](assets/ez-flow.gif)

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

Les états Jira sont des noms de statut. Un ticket n'est jamais reculé : un ticket déjà terminé reste tel quel.

## Utilisation

`/ez-flow` ouvre le panneau (il ne s'ouvre pas seul) sur un formulaire d'un seul écran, chaque champ recalculé
d'après ceux du dessus :

1. **Parcours** : hotfix (présélectionné), release ou preprod ; **Preprod** : la branche de preprod, en preprod seulement.
2. **Tag** : proposé d'après les tags d'`origin` (patch pour un hotfix, mineure pour une release, `-rcN` en preprod),
   reproposé à chaque changement de parcours, modifiable ; un tag déjà existant est refusé.
3. **MR** : les MR ouvertes, approuvées et mergeables qui visent `main` (hotfix) ou `main` et `develop` (release,
   preprod), à cocher (filtre par titre, branche ou ticket). Les MR venant d'un fork, ou dont la branche source est
   `main`, `develop`, une branche de preprod, de hotfix ou de release, ne sont pas proposées.
4. **Résumé** (branche, tag, MR, état Jira, label), puis **Lancer** (grisé tant qu'un champ est en erreur ou en chargement).
5. **Étapes**, regroupées (Préparation, MR, Livraison, Suivi) avec un compteur : le bouton de l'étape courante porte
   son action (**Créer la branche**, **Merger !15**, **Poser le tag**…). Une étape en échec se relance avec
   **Reprendre**.

Étapes d'un hotfix ou d'une release vers la production : vérifier `main`, `develop`, le tag et les droits de push ;
créer la branche ; merger chaque MR dans la branche (la MR est redirigée vers elle, puis sa branche source supprimée
une fois la MR mergée) ; rédiger le changelog technique ; créer la MR de la branche ; merger dans `main` ; poser le
tag ; merger dans `develop` ; supprimer la branche ; passer les tickets à l'état visé.

En preprod : préparer la branche et sa MR vers `develop` ; merger chaque MR (label posé, ni redirection ni
suppression) ; rédiger le changelog technique et l'ajouter à la description de la MR de preprod sous `## <tag>` ;
poser le tag ; passer les tickets à l'état visé.

À la fin : tag, lien de la MR, branches, tickets déplacés ou inchangés, et le **changelog métier** (à rédiger avec
Claude, puis **Copier**).

### Votre copie de travail n'est pas touchée

Tout se passe dans un worktree temporaire placé sous `.git/ez-flow/<tag>`, en HEAD détaché : le mod ne crée, ne
modifie ni ne supprime aucune branche locale, et pousse chaque étape vers la branche distante par une refspec
explicite. Depuis votre copie, il ne fait que `fetch` (branches sans tags, puis les tags d'`origin` copiés sous
`refs/ez-flow/tags/` : vos tags locaux ne sont jamais écrasés), des lectures (`for-each-ref`, `rev-parse`, `show`)
et l'ajout ou le retrait du worktree.

### Changelogs

Deux changelogs, rédigés par Claude sur bouton, hors de la conversation : le **technique** (description de la MR, sur
le modèle de MR du dépôt) et le **métier** (pour les utilisateurs, sans détails techniques). **Régénérer** relance la
rédaction.

### Conflits

Un merge en conflit arrête l'étape et liste les fichiers. **🤖 Corriger le conflit avec Claude** lui demande, dans la
conversation, de résoudre le conflit dans le worktree et de commiter le merge, sans rien pousser. **Reprendre** ne
continue que si le merge a bien été commité. Si le push qui suit est refusé (`origin` a avancé), **Reprendre** relit
la branche et refait le merge, conflit compris.

### Reprise

La progression est enregistrée avant et après chaque étape : après un redémarrage, `/ez-flow` rouvre le parcours sur
l'étape où il s'était arrêté. **Abandonner** (deux appuis) efface le parcours enregistré et retire le worktree, sans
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
- Une MR qui a changé depuis le lancement (nouveau commit, fermée, repassée en brouillon ou plus approuvée) arrête son
  étape ; un nouveau commit est mergé à l'appui suivant, une fois la MR vérifiée.
- Un tag abandonné ne se relance pas tant que sa branche existe sur `origin` ; au second appui sur **Abandonner**, un
  message liste la branche et les MR redirigées à nettoyer.
- L'étape de vérification contrôle que `origin/main` et `origin/develop` existent ; tout part de leur état distant
  après le `fetch`.

## Développement

```bash
claude plugin validate .
claude plugin test .
```
