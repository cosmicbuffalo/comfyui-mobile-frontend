"""What this node hands the optional auth node (comfyui-multiuser) at startup.

Registered from an on_startup hook, not at import: custom nodes load
alphabetically, so the auth node has usually not been imported yet when this
node's entry point runs, and a registration made then would resolve to "no
auth node installed" and stick. By startup every node is loaded, and the gate
does not close its registry until it serves its first request.
"""
import mobile_app_push
import mobile_auth
import mobile_feedback_follows
import mobile_push_prefs
import mobile_web_push
from mobile_viewer_scope import hidden_file_paths, hidden_workflow_paths


def _sweep_deleted_account(user_id):
    """Drop what a deleted account left behind in this node's stores.

    No self-service route can do it: the account that would clear its own rows
    no longer exists. Each store is swept on its own, so one failing leaves the
    others done.
    """
    def push_registrations():
        mobile_web_push.remove_owned_subscriptions(user_id)
        mobile_app_push.remove_owned_targets(user_id)

    for label, sweep in (
        ('push', push_registrations),
        # Its notification preferences, and the feedback issues it followed
        # (titles and reply tokens).
        ('push preferences', lambda: mobile_push_prefs.remove_user(user_id)),
        ('feedback follows', lambda: mobile_feedback_follows.remove_user(user_id)),
    ):
        try:
            sweep()
        except Exception as exc:
            print(f'[Mobile Frontend] {label} sweep for deleted account failed '
                  f'({type(exc).__name__})', flush=True)


async def register(app):
    """Hand over the hidden state and the account-deletion sweep."""
    mobile_auth.declare_multiuser_aware()
    # No model provider: this release has no screen to clear a model mark, so
    # it does not ask the auth node to hide models either.
    registered = {
        'files': mobile_auth.register_hidden_file_provider(hidden_file_paths),
        'workflows': mobile_auth.register_hidden_workflow_provider(hidden_workflow_paths),
    }
    # False also means "no auth node" or "one too old to have the hook". With
    # accounts enabled it can only mean the registration failed, which leaves
    # the auth node deciding visibility without this node's marks. The mobile
    # routes still consult them directly, so this is reported, not fatal.
    missed = sorted(kind for kind, ok in registered.items() if not ok)
    if missed and mobile_auth.is_enabled():
        print(
            f"[\033[33mMobile Frontend\033[0m] accounts are enabled but the "
            f"auth node did not take this node's hidden-{'/'.join(missed)} "
            f"state. It will decide visibility without it; upgrade the "
            f"auth node if these should be shared.",
            flush=True,
        )
    # Degrades quietly on an old or absent auth node: no announcements.
    mobile_auth.register_user_deleted_hook(_sweep_deleted_account)
