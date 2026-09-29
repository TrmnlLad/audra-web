## What & why

<!-- What does this change, and why is it needed? Link an issue if there is one. -->

## How it was tested

<!-- Commands run, devices/browsers tried. For UI changes, add a screenshot. -->

## Production impact

Merging this deploys to the live site automatically.

- [ ] CI is green (backend + frontend)
- [ ] Touches `backend/` → the backend restarts on deploy
- [ ] Touches the database schema → the change is additive and safe to run twice
- [ ] Touches `deploy/` → the owner must reinstall services by hand after merge
- [ ] No secrets, credentials, or user data in the diff
