//! A person's name and address as a line shows them, held to the table the web's `shownName` is held to too
//! (fixtures/shown-names.json, apps/web/src/lib/trust/shown-name.test.ts).

use hushos_core::{shown_address, shown_name};
use serde_json::Value;

#[test]
fn names_and_addresses_are_shown_as_the_table_says() {
    let table: Value = serde_json::from_str(include_str!("../fixtures/shown-names.json")).unwrap();
    let rows = |list: &str, text: &str| {
        let rows = table[list].as_array().unwrap();
        assert!(!rows.is_empty());
        rows.iter()
            .map(|row| (row["case"].clone(), row[text].as_str().unwrap().to_owned(), row["shown"].clone()))
            .collect::<Vec<_>>()
    };
    for (case, name, shown) in rows("cases", "name") {
        assert_eq!(shown_name(&name).as_deref(), shown.as_str(), "{case}");
    }
    for (case, address, shown) in rows("addresses", "address") {
        assert_eq!(shown_address(&address).as_deref(), shown.as_str(), "{case}");
    }
}
