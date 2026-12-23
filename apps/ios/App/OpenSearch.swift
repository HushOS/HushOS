import UIKit

/*
 * Closes a search that is open, before the tabs it is in go away. SwiftUI closes it only while the tab bar holding its
 * field is already being taken down, and UIKit ends the app there (an assertion in UITabBarController, iOS 26 and 27).
 */
@MainActor enum OpenSearch {
    static func close() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows { window.rootViewController.map(close(in:)) }
        }
    }

    private static func close(in controller: UIViewController) {
        if let search = controller.navigationItem.searchController, search.isActive {
            // First: once the search is closed, its keyboard no longer goes, and stays over the next screen.
            search.searchBar.searchTextField.resignFirstResponder()
            search.isActive = false
        }
        controller.children.forEach(close(in:))
        controller.presentedViewController.map(close(in:))
    }
}
