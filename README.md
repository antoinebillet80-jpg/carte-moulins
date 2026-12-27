# 🗺️ Carte des Moulins

Site collaboratif pour visualiser et gérer les moulins sur une carte OpenStreetMap (Leaflet).
Les données sont stockées dans un fichier GPX sur Google Drive, et les photos dans un dossier Drive.

Site en production : https://cartedesmoulins.org

## ✨ Fonctionnalités

- 🗺️ Carte interactive (Leaflet, fonds OpenStreetMap)
- 📍 Affichage des moulins contenus dans le fichier GPX partagé
- ➕ Ajout d'un moulin en cliquant sur la carte
- ✏️ Modification et 🗑️ suppression d'un moulin
- 📸 Ajout de photos à un moulin (réduites automatiquement avant envoi)
- 🔒 Modifications limitées aux départements autorisés pour chaque utilisateur
- 🔐 Connexion avec un compte Google

## 🏗️ Architecture

| Élément | Rôle |
|---|---|
| **Frontend** (`src/`) | React + Vite, carte Leaflet |
| **Fonctions** (`functions/`) | API Cloudflare Pages Functions : connexion, lecture et écriture du GPX, photos |
| **`shared/lib.js`** | Logique commune : jetons de session, accès Google Drive, contrôle des départements |
| **Google Drive** | Fichier GPX et dossier `Moulins_Photos` (propriété de `cartedesmoulins@gmail.com`) |
| **Compte de service** | Lit et met à jour le fichier GPX et lit la liste des autorisations |
| **Apps Script** | Crée les nouvelles photos dans Drive avec les droits du compte de l'association |
| **geo.api.gouv.fr** | Détermine le département d'un point à partir de ses coordonnées |

Les points de la carte sont enregistrés dans le GPX sur Drive : seules les différences (points ajoutés, modifiés ou supprimés) sont vérifiées par le serveur avant mise à jour.

## 🔑 Droits d'accès

Le fichier des autorisations est une Google Sheet dont l'identifiant est `PERMISSIONS_SHEET_ID`. Une ligne par utilisateur :

| email | departements |
|---|---|
| `marie@example.com` | `38 69` |
| `jean@example.com` | `*` |
| `lecteur@example.com` | *(vide, lecture seule)* |

- `*` : tous les départements.
- Plusieurs départements séparés par des espaces, virgules ou points-virgules.
- Un compte absent de la feuille ne peut pas se connecter au site.
- Les droits sont relus au plus toutes les 60 secondes.

Un point situé hors des départements de l'utilisateur ne peut être ni ajouté, ni modifié, ni supprimé. Le navigateur le signale tout de suite, et le serveur refuse l'enregistrement dans tous les cas.

## ⚙️ Configuration (Cloudflare Pages)

Variables à définir dans le projet Pages (Settings → Variables and Secrets) :

| Nom | Type | Contenu |
|---|---|---|
| `GOOGLE_CLIENT_ID` | Texte | Identifiant client OAuth Google |
| `GOOGLE_CLIENT_SECRET` | Secret | Secret client OAuth Google |
| `SESSION_SECRET` | Secret | Chaîne aléatoire longue, signe les sessions |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | Secret | Contenu complet du fichier JSON du compte de service |
| `PERMISSIONS_SHEET_ID` | Texte | Identifiant de la Google Sheet des autorisations |
| `APPS_SCRIPT_URL` | Texte | URL `/exec` du script d'envoi de photos |
| `PHOTO_SECRET` | Secret | Même valeur que la propriété `SECRET` du script |

Après toute modification de variable, redéployer le projet.

Côté Google Cloud (client OAuth) : ajouter une URI de redirection par domaine utilisé :
- `https://cartedesmoulins.org/auth/google/callback`
- `https://moulins-9ci.pages.dev/auth/google/callback`

Côté Google Drive :
- Le dossier `Carte` (et donc le GPX et `Moulins_Photos`) est partagé en **Éditeur** avec le compte de service.
- La Google Sheet des autorisations est partagée en **Lecteur** avec le compte de service.

## 📸 Script d'envoi de photos

Le script Apps Script est créé dans le compte `cartedesmoulins@gmail.com`, puis publié comme application Web (exécution en tant que soi-même, accès à tout le monde). Il reçoit la photo et la crée dans `Moulins_Photos`.

Propriétés du script :
- `FOLDER_ID` : identifiant du dossier `Moulins_Photos`
- `SECRET` : chaîne aléatoire, identique à `PHOTO_SECRET` dans Cloudflare

Pour modifier le script : publier une nouvelle version du déploiement, car l'URL ne change pas.

## 🧑‍💻 Développement local

```powershell
npm install
npm run dev
```

`npm run dev` lance uniquement le frontend, sur http://localhost:5173. Les appels `/api/…` ne fonctionnent pas en local : ils nécessitent les variables ci-dessus et le déploiement Cloudflare.

Vérifications avant de pousser :

```powershell
npm run build
npm run lint
```

## 🚀 Déploiement

Le projet est relié à GitHub (`antoinebillet80-jpg/carte-moulins`, branche `main`) :
- Build : `npm run build`
- Répertoire de sortie : `dist`
- Chaque `git push` sur `main` déclenche un déploiement automatique.

## 📚 Ressources utiles

- [Documentation Leaflet](https://leafletjs.com/)
- [Cloudflare Pages Functions](https://developers.cloudflare.com/pages/functions/)
- [API Google Drive](https://developers.google.com/drive/api)
- [Apps Script : applications Web](https://developers.google.com/apps-script/guides/web)
- [API geo.api.gouv.fr](https://geo.api.gouv.fr/docs)
