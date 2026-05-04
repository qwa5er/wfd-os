# How to push this repo to GitHub

You have two paths. Pick whichever is easier.

---

## Option A — Web UI (no terminal needed)

1. Unzip `wfd-os-repo.zip` somewhere on your computer.
2. Go to https://github.com/new
3. Set:
   - **Repository name:** `wfd-os` (or whatever you want)
   - **Description:** `WFD-OS — Wildfire Drone Operating System · NASA SBIR FY2025 Solicitation 86`
   - **Public** (required for GitHub Pages on free accounts)
   - **Do not** check "Add a README", "Add .gitignore", or "Add a license" — the zip already has them.
4. Click **Create repository**.
5. On the new empty repo page, click the **uploading an existing file** link.
6. Drag-and-drop **everything inside** the unzipped `wfd-os-repo/` folder (not the folder itself — its contents). Make sure the dotfiles like `.github/` and `.gitignore` come along (on Mac, Cmd+Shift+. shows hidden files in Finder; on Windows, enable "Show hidden files" in Explorer view options).
7. Commit message: `Initial commit — WFD-OS hackathon build`
8. Click **Commit changes**.

Your repo is live. To enable the live demo:

9. Repo → **Settings** → **Pages** → Source: **GitHub Actions**.
10. Wait ~1 minute. The Actions tab will show the deploy job. When it goes green, your demo is live at:
    `https://<your-username>.github.io/wfd-os/`

---

## Option B — Terminal (faster if you have git installed)

```bash
# 1. Unzip and enter the directory
unzip wfd-os-repo.zip
cd wfd-os-repo

# 2. Initialize git
git init -b main
git add .
git commit -m "Initial commit — WFD-OS hackathon build"

# 3. Create the GitHub repo. Two ways:

# Way 1: with GitHub CLI (gh) — easiest if installed
gh repo create wfd-os --public --source=. --remote=origin --push

# Way 2: manual — go to https://github.com/new, create empty repo named wfd-os,
# then run:
git remote add origin https://github.com/<your-username>/wfd-os.git
git push -u origin main

# 4. Enable Pages (one-time):
#    Repo → Settings → Pages → Source: GitHub Actions
#    The deploy.yml workflow will publish automatically on every push.
```

Live demo at: `https://<your-username>.github.io/wfd-os/`

---

## What's in the zip

```
wfd-os-repo/
├── index.html                    ← The demo (132 KB, double-click to run)
├── README.md                     ← Project page on GitHub
├── LICENSE                       ← MIT
├── CHANGELOG.md
├── CONTRIBUTING.md
├── build.sh                      ← Re-builds index.html from src/
├── .gitignore
├── .github/
│   └── workflows/
│       └── deploy.yml            ← Auto-deploys to GitHub Pages on push
├── src/
│   ├── wfd_os.shell.html         ← HTML/CSS shell
│   └── engine.js                 ← Simulation + globe engine
├── docs/
│   ├── NASA_Nontraditional_Aviation_Operations_for_Wildfire_Response__1_.pdf
│   ├── WFD_OS_Hackathon_Template.docx
│   ├── Building_Prompts__1_.pdf
│   ├── st0.pdf
│   └── wildfire-ops_v2_original.html
└── assets/
    └── wfd_unified_architecture.svg
```

## After pushing

For the SBIR submission package, link reviewers to:

- **Live demo:** `https://<you>.github.io/wfd-os/`
- **Source:** `https://github.com/<you>/wfd-os`
- **Architecture diagram:** `https://github.com/<you>/wfd-os/blob/main/assets/wfd_unified_architecture.svg`
- **Solicitation gap mapping:** in the README and rendered live in the Compare modal.

That's the full submission surface.
