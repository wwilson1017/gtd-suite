"""Super Short URLs: a page or link claims ss.page/<name>, picked or made up, which
redirects (never serves) to its own address; 100 per account, freed with ''."""

import pytest

from backend import db, lists, logscrub, sites
from backend.common import ValidationError
from backend.tests.conftest import turn_on
from backend.tests.plans.test_sites_lifecycle import grant
from backend.tests.test_sites_lifecycle import account as account


@pytest.fixture()
def confirmed(account):
    grant(account, "max")  # what a confirmed email gets while the suite is free
    return account


def test_page_gets_a_made_up_name_that_redirects_in_any_case(confirmed, client):
    page = sites.publish(confirmed, "Hello")
    made = sites.update(confirmed, page["id"], short_name=sites.GENERATE)
    name = made["short_name"]
    assert len(name) == 4 and set(name) <= set(sites._EASY)
    assert made["short_address"] == f"https://ss.example/{name}" and made["address"] == page["address"]
    sites.flush_views()  # earlier tests' counts
    for typed in (name, name.upper()):
        response = client.get(f"https://ss.example/{typed}", follow_redirects=False)
        assert response.status_code == 302 and response.headers["location"] == page["address"]
    assert sites.flush_views() == 0  # the page counts its own view, not the redirect
    sites.update(confirmed, page["id"], status="unpublished")
    gone = client.get(f"https://ss.example/{name}", follow_redirects=False)  # an unknown name: on to Sites
    assert gone.headers["location"] == f"https://sites.example/{name}"


def test_page_on_the_path_goes_to_its_coded_address(confirmed, client):
    with db.transaction() as conn:
        conn.execute("UPDATE lists SET sites_own_host = 0 WHERE id = ?", (confirmed,))
    page = sites.publish(confirmed, "Hello")
    sites.update(confirmed, page["id"], short_name="menu")
    response = client.get("https://ss.example/menu", follow_redirects=False)
    assert response.headers["location"] == page["address"]
    assert client.get(response.headers["location"]).status_code == 200
    kept = client.get("https://ss.example/MENU?lang=fr", follow_redirects=False)  # the query goes along
    assert kept.headers["location"] == page["address"] + "?lang=fr"
    assert [s["id"] for s in sites.list_sites(confirmed, query="ss.example/menu")] == [page["id"]]


def test_picked_names_rename_free_and_the_cap(confirmed, monkeypatch):
    page = sites.publish(confirmed, "Hello")
    other = sites.publish(confirmed, "Other")
    assert sites.update(confirmed, page["id"], short_name="menu")["short_name"] == "menu"
    assert sites.update(confirmed, page["id"], short_name=sites.GENERATE)["short_name"] == "menu"  # a retry keeps it
    with pytest.raises(ValidationError, match="taken"):
        sites.update(confirmed, other["id"], short_name="menu")
    with pytest.raises(ValidationError, match="reserved"):
        sites.update(confirmed, other["id"], short_name="admin")
    monkeypatch.setattr(sites.common, "short_name_cap_for", lambda hosted, plan=None: 1)
    assert sites.update(confirmed, page["id"], short_name="lunch")["short_name"] == "lunch"  # a rename, not a second
    with pytest.raises(ValidationError, match="limit"):
        sites.update(confirmed, other["id"], short_name=sites.GENERATE)
    freed = sites.update(confirmed, page["id"], short_name="")
    assert freed["short_name"] is None and freed["short_address"] != "https://ss.example/lunch"
    assert sites.lookup_short("lunch") is None
    assert sites.update(confirmed, other["id"], short_name="lunch")["short_name"] == "lunch"


def test_unconfirmed_account_gets_none(account):
    page = sites.publish(account, "Hello")
    with pytest.raises(ValidationError):
        sites.update(account, page["id"], short_name=sites.GENERATE)


def test_four_crowded_moves_to_five(confirmed, monkeypatch):
    sites.shorten(confirmed, "https://x.example", short_name="aaaa")
    page = sites.publish(confirmed, "Hello")
    picks = iter("aaaa" * 20 + "bbbbb")
    monkeypatch.setattr(sites.secrets, "choice", lambda alphabet: next(picks))
    assert sites.update(confirmed, page["id"], short_name=sites.GENERATE)["short_name"] == "bbbbb"


def test_the_browser_and_the_agent_link_pass_it_through(client):
    client.post("/api/lists", json={})
    lid = client.get("/api/app/session").json()["list_id"]
    client.headers["X-List"] = str(lid)
    grant(lid, "max")
    turn_on(lid, "sites")
    page = sites.publish(lid, "Hello")
    put = client.put(f"/api/app/sites/{page['id']}", json={"short_name": "menu"})
    assert put.status_code == 200 and put.json()["short_address"].endswith("/menu")
    link = f"/link/{lists.get_list(lid)['agent_token']}"
    freed = client.post(f"{link}?cmd=EDIT_SITE&id={page['id']}", json={"short_name": ""}).json()["site"]
    assert freed["short_name"] is None
    answer = client.post(f"{link}?cmd=EDIT_SITE&id={page['id']}", json={"short_name": "*"})
    assert answer.status_code == 200, answer.text
    made = answer.json()["site"]
    assert len(made["short_name"]) == 4 and made["short_name"] != "menu"


def test_the_panel_checks_a_name_or_suggests_one(client):
    client.post("/api/lists", json={})
    lid = client.get("/api/app/session").json()["list_id"]
    client.headers["X-List"] = str(lid)
    grant(lid, "max")
    page = sites.publish(lid, "Hello")
    other = sites.publish(lid, "Other")
    sites.update(lid, other["id"], short_name="menu")
    check = f"/api/app/sites/{page['id']}/short-name"
    made = client.get(check)
    assert made.status_code == 200 and made.headers["cache-control"] == "no-store"
    assert made.json()["free"] and len(made.json()["name"]) == 4
    assert client.get(check, params={"name": "lunch"}).json() == {"name": "lunch", "free": True}
    assert client.get(check, params={"name": "menu"}).json()["why"] == "That short name is already taken"
    assert client.get(check, params={"name": "admin"}).json()["why"] == "That short name is reserved"
    assert client.get(check, params={"name": "app"}).json()["why"] == "That short name is reserved"
    assert not client.get(check, params={"name": "ab"}).json()["free"]
    assert sites.get_site(lid, page["id"])["short_name"] is None  # nothing claimed
    assert client.get("/api/app/sites/999999/short-name").status_code == 404


def test_a_refused_suggestion_still_names_a_string_and_says_why(account):
    page = sites.publish(account, "Hello")  # unconfirmed: no short names
    answer = sites.short_name_check(account, None, page["id"])
    assert isinstance(answer["name"], str) and not answer["free"] and "not part of" in answer["why"]


def test_a_checked_name_never_reaches_a_log():
    # The owner may try one of their own coded addresses as a short name.
    line = "GET /api/app/sites/4/short-name?name=menu-abcdefghij HTTP/1.1"
    assert logscrub.scrub(line) == "GET /api/app/sites/4/short-name?name=*** HTTP/1.1"
