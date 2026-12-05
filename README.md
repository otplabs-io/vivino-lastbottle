# vivino-lastbottle
Chrome extension to show pricings and ratings for wines being sold on lastbottlewines.com

<kbd> ![Screenshot](store-assets/screenshot-1-sidebar-on-offer.png "Screenshot")</kbd>

<kbd> ![Screenshot](store-assets/screenshot-2-ratings-and-prices.png "Screenshot")</kbd>

The sidebar shows each match's rating, average market price and best price online, with the vintage on the page listed first. Results are cached for an hour.

## How to use?
1. Have node.js and yarn installed
1. Execute `yarn` to install dependencies
1. Execute `yarn build` to build extension
1. Go to [chrome://extensions/](chrome://extensions) and turn on Developer mode
1. Press Load unpacked button and select public folder in the prompt window
1. Open an offer on lastbottlewines.com

To package it for the Chrome Web Store, zip the contents of `public` without the `.map` files. `vivino-lastbottle-v2.zip` is the current build.

## Project layout
- `src/contentScript/`: reads the wine name from the Last Bottle page and draws the sidebar
- `src/bgScript/api/search.js`: looks the wine up on Vivino and picks the matches
- `src/bgScript/api/cache.js`: one-hour results cache in `chrome.storage.local`
- `public/`: the built extension (load this folder in Chrome)
- `store-assets/`: Chrome Web Store icon, screenshots and promo tiles, with their sources in `store-assets/source/`
