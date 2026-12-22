# Changelog

## [1.16.0](https://github.com/HushOS/HushOS/compare/v1.15.1...v1.16.0) (2026-12-22)


### Features

* **android:** keep file names out of the app switcher ([#753](https://github.com/HushOS/HushOS/issues/753)) ([33b153b](https://github.com/HushOS/HushOS/commit/33b153ba65466a540aaa9df540b861b09f16b53e))
* **auth:** give a phone app that asks a sign-up code ([#746](https://github.com/HushOS/HushOS/issues/746)) ([4536732](https://github.com/HushOS/HushOS/commit/4536732634eb5abc0611a383a161ff59a4edfea4))
* **auth:** seal the stored account key under a key from the server setup ([#696](https://github.com/HushOS/HushOS/issues/696)) ([42002e0](https://github.com/HushOS/HushOS/commit/42002e0f891803fc19cc77409163bf4273854121))
* **drive:** carry and freeze items that don't open in a key change ([#679](https://github.com/HushOS/HushOS/issues/679)) ([a7eb5b6](https://github.com/HushOS/HushOS/commit/a7eb5b6bb92328a57373e3b36446adc0d3b599ce))
* **drive:** check and repair replaced keys and names on the phones ([#735](https://github.com/HushOS/HushOS/issues/735)) ([bc7079f](https://github.com/HushOS/HushOS/commit/bc7079f06d7aa174184414643cc9d49ce7a3cba7))
* **drive:** finish a key change on the phones past what doesn't open ([#743](https://github.com/HushOS/HushOS/issues/743)) ([7e9e880](https://github.com/HushOS/HushOS/commit/7e9e880d9bf92df0687a233e04be9862cd38ce51))
* **drive:** keep the key or name that someone else's move or rename replaces ([#670](https://github.com/HushOS/HushOS/issues/670)) ([98a2c4b](https://github.com/HushOS/HushOS/commit/98a2c4ba0edee360d52658bfb59d5ff9d23f2d4d))
* **drive:** seal what a new file's bytes say of it beside its name ([#757](https://github.com/HushOS/HushOS/issues/757)) ([e758a18](https://github.com/HushOS/HushOS/commit/e758a188eb3f3ba027be68166e0f553f422f29a2))
* **mobile:** say which recovery word is wrong, and always answer Reset ([#732](https://github.com/HushOS/HushOS/issues/732)) ([44f716a](https://github.com/HushOS/HushOS/commit/44f716af5ad1e3dfb2d6a7573fe62354b196119e))
* **phones:** ask before showing the recovery phrase ([#747](https://github.com/HushOS/HushOS/issues/747)) ([2bef94a](https://github.com/HushOS/HushOS/commit/2bef94a6eb156c7d481d97b00a85aaebab9834af))
* **phones:** cut the apps' words and shorten their messages ([#756](https://github.com/HushOS/HushOS/issues/756)) ([6a13971](https://github.com/HushOS/HushOS/commit/6a139716d2fd685b9b85e609d10c1b549a425587))
* **web:** add five posts that answer plain questions, and rewrite four ([#704](https://github.com/HushOS/HushOS/issues/704)) ([5052659](https://github.com/HushOS/HushOS/commit/5052659b33b65b909f4dc117eb9c51eff11a9f1b))
* **web:** check what others moved or renamed, and put a broken one right ([#671](https://github.com/HushOS/HushOS/issues/671)) ([dbd27f9](https://github.com/HushOS/HushOS/commit/dbd27f9cda67d9ce398ab6abfa9f89d35c43b64f))
* **web:** correct the public pages and give each its own title and search data ([#697](https://github.com/HushOS/HushOS/issues/697)) ([1f48c54](https://github.com/HushOS/HushOS/commit/1f48c54a5c57daedbf26430e9c1dd32c0e36c3a5))
* **web:** create an account in four steps in one tab ([#700](https://github.com/HushOS/HushOS/issues/700)) ([962edb4](https://github.com/HushOS/HushOS/commit/962edb4d3426428e93966abc1eeb2df731c2cd99))
* **web:** cut the app's words and shorten its messages ([#725](https://github.com/HushOS/HushOS/issues/725)) ([2279ac7](https://github.com/HushOS/HushOS/commit/2279ac7283309c28dbccf276b7f5a14578391f83))
* **web:** give Invite friends its own rows and a seat for each friend ([#708](https://github.com/HushOS/HushOS/issues/708)) ([2ee8c56](https://github.com/HushOS/HushOS/commit/2ee8c56ac3350458c0514388c6f3097e47d8e95e))
* **web:** keep the picked item in place as Info opens and closes ([#741](https://github.com/HushOS/HushOS/issues/741)) ([fa31327](https://github.com/HushOS/HushOS/commit/fa313271fd46f0fea424d2132017f7af49e6a100))
* **web:** make account a short settings page per topic ([#699](https://github.com/HushOS/HushOS/issues/699)) ([d40080b](https://github.com/HushOS/HushOS/commit/d40080b07bc1bc4803e40d483e3c7d58e4262fd4))
* **web:** new site header, menu and footer, and a shorter security page ([#707](https://github.com/HushOS/HushOS/issues/707)) ([67d0b02](https://github.com/HushOS/HushOS/commit/67d0b02e43aad9c522c626b85da80011d81f9c52))
* **web:** open Home on the latest files and what came from others ([#710](https://github.com/HushOS/HushOS/issues/710)) ([08e53c5](https://github.com/HushOS/HushOS/commit/08e53c5b15b696256aa12480fdefd3a74651ad74))
* **web:** put the family on one page with tabs, and list tags and shares once ([#703](https://github.com/HushOS/HushOS/issues/703)) ([d96afd3](https://github.com/HushOS/HushOS/commit/d96afd3eccfc350468938edc0613a41c7ab85bc1))
* **web:** redraw the Family page ([#727](https://github.com/HushOS/HushOS/issues/727)) ([e0baefc](https://github.com/HushOS/HushOS/commit/e0baefc9f38a01b6b075459201c4e5706f65f534))
* **web:** redraw two-step sign-in in Settings and at sign-in ([#714](https://github.com/HushOS/HushOS/issues/714)) ([21e3c94](https://github.com/HushOS/HushOS/commit/21e3c94c936fe941e5d169ccc5a4641436b79cf8))
* **web:** say two-step sign-in, sign-in and recovery in fewer words ([#742](https://github.com/HushOS/HushOS/issues/742)) ([e149417](https://github.com/HushOS/HushOS/commit/e1494174234306ca63ccae5be09558c509828812))
* **web:** say whose invite a sign-up code is, and what it gives ([#726](https://github.com/HushOS/HushOS/issues/726)) ([91c302d](https://github.com/HushOS/HushOS/commit/91c302d5156e35f31d02e04f79bd9647f294e3a4))
* **web:** show both sides of a folder on the front page ([#737](https://github.com/HushOS/HushOS/issues/737)) ([9f4831d](https://github.com/HushOS/HushOS/commit/9f4831d694f7742132c201bd70cff8b8cb0e9dd2))
* **web:** show the lock-screen example on the phone apps page ([#764](https://github.com/HushOS/HushOS/issues/764)) ([bc99554](https://github.com/HushOS/HushOS/commit/bc99554d8f5df1b9473b045330e63ea350b7973c))
* **web:** show what fills the plan in pricing's planner ([#728](https://github.com/HushOS/HushOS/issues/728)) ([e416d4e](https://github.com/HushOS/HushOS/commit/e416d4e317584c13c20035e5a897192aba43c870))
* **web:** show what the phone apps do on their page ([#730](https://github.com/HushOS/HushOS/issues/730)) ([af34264](https://github.com/HushOS/HushOS/commit/af34264fbf9255db325f2faadb01934ca4fcce2d))


### Bug fixes

* **android:** carry a key change past a page of items that can't be tried yet ([#666](https://github.com/HushOS/HushOS/issues/666)) ([1832230](https://github.com/HushOS/HushOS/commit/183223028d068c839e9b1c02148ba66488f6f8e0))
* **android:** keep a key change's new keys from other writes until the server takes them ([#674](https://github.com/HushOS/HushOS/issues/674)) ([f210384](https://github.com/HushOS/HushOS/commit/f210384f1aad17c968cc863cd27a478876993ac5))
* **android:** keep every failed transfer and its copy ([#763](https://github.com/HushOS/HushOS/issues/763)) ([3092ec7](https://github.com/HushOS/HushOS/commit/3092ec7d923b5b65300f0df04dc78a1fa2d444eb))
* **android:** never answer a sheet that has closed ([#750](https://github.com/HushOS/HushOS/issues/750)) ([1fa437b](https://github.com/HushOS/HushOS/commit/1fa437b827c7455bdd4712077a980e2fdcbe30b7))
* **android:** one selection bar that fits, and colours that read in the dark ([#683](https://github.com/HushOS/HushOS/issues/683)) ([0e23a13](https://github.com/HushOS/HushOS/commit/0e23a1387bfff3c9ea8ca8ad5ee2d6be659c4ba8))
* **apps:** repair a family's list of shares that stops its key changes ([#689](https://github.com/HushOS/HushOS/issues/689)) ([7aa5eab](https://github.com/HushOS/HushOS/commit/7aa5eab307758319c52872d6a962ed17346ef143))
* **auth:** clear a removed browser that is just opening its page ([#759](https://github.com/HushOS/HushOS/issues/759)) ([3db0a14](https://github.com/HushOS/HushOS/commit/3db0a14cebf60f7fd52893b4b7a5ec289f8e9c6d))
* **auth:** count an IPv6 address by its network in every limit ([#693](https://github.com/HushOS/HushOS/issues/693)) ([7fc4d37](https://github.com/HushOS/HushOS/commit/7fc4d3718569be6097bea5fc4dfbb631c142155f))
* **auth:** end a password reset that another tab has moved on from ([#713](https://github.com/HushOS/HushOS/issues/713)) ([2f3e472](https://github.com/HushOS/HushOS/commit/2f3e4723fa0c1030b6179d99da224ed55aa0a411))
* **auth:** keep a first settings key from outliving the keys it was made under ([#695](https://github.com/HushOS/HushOS/issues/695)) ([7892d90](https://github.com/HushOS/HushOS/commit/7892d904cac61b94ec0414c023fde1509b6df8ff))
* **auth:** let someone who invited a friend delete their account ([#701](https://github.com/HushOS/HushOS/issues/701)) ([a6277ec](https://github.com/HushOS/HushOS/commit/a6277ec8df75bdea2f805cc5ee7fa6de11ab7ddb))
* **auth:** say the other device refused, whenever it did ([#729](https://github.com/HushOS/HushOS/issues/729)) ([4f6aef5](https://github.com/HushOS/HushOS/commit/4f6aef57097f04fdbc9e718abf02dad8dda7ed1d))
* **billing:** carry a family's size from sign-up to its checkout ([#724](https://github.com/HushOS/HushOS/issues/724)) ([efea963](https://github.com/HushOS/HushOS/commit/efea963f39f312bbf1896052c7f0ee98c2aa6ed8))
* **crypto:** seal new reports the current way only, and open links however accents were typed ([#694](https://github.com/HushOS/HushOS/issues/694)) ([4c43c79](https://github.com/HushOS/HushOS/commit/4c43c79ba7e187a240ddcb6da5c2664d99b9790d))
* **db:** count the space an account holds from invites ([#702](https://github.com/HushOS/HushOS/issues/702)) ([6e9ecc8](https://github.com/HushOS/HushOS/commit/6e9ecc85630360af555d90a8fad754799cc02994))
* **drive:** change every key that can be changed when some items don't open ([#667](https://github.com/HushOS/HushOS/issues/667)) ([f4a04f4](https://github.com/HushOS/HushOS/commit/f4a04f459faec7b43bcc0dc1a8e061453274e122))
* **drive:** delete for good only what a save run made and nobody has changed ([#668](https://github.com/HushOS/HushOS/issues/668)) ([1edbc4d](https://github.com/HushOS/HushOS/commit/1edbc4d545685e2f807e87d1f8966e6e3a4544df))
* **drive:** hold writes under a folder a key change is walking, in a personal drive ([#673](https://github.com/HushOS/HushOS/issues/673)) ([181d1d4](https://github.com/HushOS/HushOS/commit/181d1d441a69d4bb28e1461d2766d16002bf2c71))
* **drive:** keep links a device doesn't know through its key change ([#705](https://github.com/HushOS/HushOS/issues/705)) ([969074b](https://github.com/HushOS/HushOS/commit/969074beb51c43e497ce7f82e349adece36f4bab))
* **drive:** let only managers delete others' work for good ([#733](https://github.com/HushOS/HushOS/issues/733)) ([9c29af3](https://github.com/HushOS/HushOS/commit/9c29af3dc7879f7dc6a68dcebf87e5d7f1045e15))
* **drive:** list the new version when Versions opened just before it landed ([#762](https://github.com/HushOS/HushOS/issues/762)) ([b258adf](https://github.com/HushOS/HushOS/commit/b258adf081b1406fbc67862ce393f90ac38e2add))
* **drive:** look for a link's kept key before a key change ends it ([#722](https://github.com/HushOS/HushOS/issues/722)) ([db4b4d9](https://github.com/HushOS/HushOS/commit/db4b4d978b1977d43355b9d3bbc5cdcd2298cc55))
* **drive:** never call an item lost when a key for it is found ([#712](https://github.com/HushOS/HushOS/issues/712)) ([3dce70d](https://github.com/HushOS/HushOS/commit/3dce70df8cb3884e03346103917538c98b9cdc1f))
* **drive:** open a file read from a row drawn before its key change ([#675](https://github.com/HushOS/HushOS/issues/675)) ([d4f0b2d](https://github.com/HushOS/HushOS/commit/d4f0b2d6ed15e2e7eadeb442b9c9a174d89c62af))
* **drive:** repair a family's list of shares that stops its key changes ([#676](https://github.com/HushOS/HushOS/issues/676)) ([a44867d](https://github.com/HushOS/HushOS/commit/a44867dff01bdfb35d3c8af94143327f0d490411))
* **families:** take ended shares off the family page on the phones ([#745](https://github.com/HushOS/HushOS/issues/745)) ([b7c22dc](https://github.com/HushOS/HushOS/commit/b7c22dc66f8f54c02cf6588f8e9b2ddfbc1de56b))
* **ios:** keep a file until its upload has landed ([#758](https://github.com/HushOS/HushOS/issues/758)) ([d4e44a2](https://github.com/HushOS/HushOS/commit/d4e44a2dc30341db785646e39c23de707d07e287))
* **ios:** leave no address on the sign-in screen after a sign-out ([#767](https://github.com/HushOS/HushOS/issues/767)) ([0d810fe](https://github.com/HushOS/HushOS/commit/0d810fe55b4d234c946a187f45d3dad8d10e0e97))
* **ios:** readable swipe actions, one per edge, and menu colours that match ([#677](https://github.com/HushOS/HushOS/issues/677)) ([17d4a37](https://github.com/HushOS/HushOS/commit/17d4a377bfc2eac48cd9deeff09f2f7427389ee5))
* **ios:** row heights, grid view like the list, and controls the list no longer clips ([#678](https://github.com/HushOS/HushOS/issues/678)) ([d68b234](https://github.com/HushOS/HushOS/commit/d68b234e7d95732459bcc52307004c56a6d66088))
* **ios:** select in the system's bottom bar, in Files and the Trash ([#681](https://github.com/HushOS/HushOS/issues/681)) ([698ad69](https://github.com/HushOS/HushOS/commit/698ad69857c8ccccf42748bd8bfed5fcac37c6fe))
* **phones:** say what helps when a version is no longer served ([#752](https://github.com/HushOS/HushOS/issues/752)) ([189456f](https://github.com/HushOS/HushOS/commit/189456f623bcb4313451bc6baff74984c3481b62))
* **phones:** wait out a key change, and owe nothing one ended elsewhere ([#684](https://github.com/HushOS/HushOS/issues/684)) ([9ffc379](https://github.com/HushOS/HushOS/commit/9ffc379fd0e81f40cb5c27bed77bfddf5929244c))
* **web:** end the server's process once it has stopped ([#709](https://github.com/HushOS/HushOS/issues/709)) ([7b79643](https://github.com/HushOS/HushOS/commit/7b796433cba33b5b09b4162496f3cc256addc058))
* **web:** finish the empty pages' icons and keep Doesn't open in view in Info ([#723](https://github.com/HushOS/HushOS/issues/723)) ([9b72382](https://github.com/HushOS/HushOS/commit/9b72382e26a4f0dc088ea79983bf62ee189960f3))
* **web:** forget a key change still owed at sign-out, or once refused for good ([#664](https://github.com/HushOS/HushOS/issues/664)) ([9751c26](https://github.com/HushOS/HushOS/commit/9751c263045f3154678993d9b1a1e16117d893d7))
* **web:** ignore malformed sign-up values, and promise no discount a creator doesn't have ([#739](https://github.com/HushOS/HushOS/issues/739)) ([aaafba9](https://github.com/HushOS/HushOS/commit/aaafba94edc6d9f5690819da03f790e6200ee94a))
* **web:** keep saying that a browser was removed ([#760](https://github.com/HushOS/HushOS/issues/760)) ([7868bcb](https://github.com/HushOS/HushOS/commit/7868bcb009622a0c1a83ed66b7f9c8067a4cdba5))
* **web:** keep the times the server sends as text ([#736](https://github.com/HushOS/HushOS/issues/736)) ([c0fee2d](https://github.com/HushOS/HushOS/commit/c0fee2d213bca58d5354e693f5ef3a6113a9edb8))
* **web:** keep what was typed before the page's script loaded ([#749](https://github.com/HushOS/HushOS/issues/749)) ([caa7b2d](https://github.com/HushOS/HushOS/commit/caa7b2d735a29034f37167de638459186e58b153))
* **web:** never let the browser send a form by itself ([#744](https://github.com/HushOS/HushOS/issues/744)) ([8ce6a4c](https://github.com/HushOS/HushOS/commit/8ce6a4cef1b60065f2629f14946cabf59fb25880))
* **web:** never send a family change again after it was refused ([#719](https://github.com/HushOS/HushOS/issues/719)) ([a674a06](https://github.com/HushOS/HushOS/commit/a674a0603084b1e0994c6ddc8957124a9c9cca8d))
* **web:** one wording for selecting, and swatch checks you can see ([#682](https://github.com/HushOS/HushOS/issues/682)) ([68db04a](https://github.com/HushOS/HushOS/commit/68db04a65a2d682483dd93a114974a3c18d4c576))
* **web:** open a damaged recovery kit for correction, and say a password is too long ([#740](https://github.com/HushOS/HushOS/issues/740)) ([50de6d6](https://github.com/HushOS/HushOS/commit/50de6d6484a1d23e9611caaf0a80e833fc955873))
* **web:** open an account whose password was cut at 128 characters ([#748](https://github.com/HushOS/HushOS/issues/748)) ([af9c026](https://github.com/HushOS/HushOS/commit/af9c026ead7a2a6d4ec4d72dd9270f9129275121))


### Performance

* **crypto:** seal and open files with the cipher's NEON code on ARM ([#754](https://github.com/HushOS/HushOS/issues/754)) ([7477aba](https://github.com/HushOS/HushOS/commit/7477aba178d0a49b188e59a60c41be62a18450fc))
* **web:** load only the post a blog page shows ([#715](https://github.com/HushOS/HushOS/issues/715)) ([eca4fb2](https://github.com/HushOS/HushOS/commit/eca4fb2833f0f7a2c0686ec5d481d0dc5b54b483))

## [1.15.1](https://github.com/HushOS/HushOS/compare/v1.15.0...v1.15.1) (2026-12-19)


### Bug fixes

* **android:** always finish changing the keys after someone's access is stopped, and keep listings true ([#663](https://github.com/HushOS/HushOS/issues/663)) ([e5fc6a0](https://github.com/HushOS/HushOS/commit/e5fc6a0e2b89efde94bcc621bc8ed1b602240163))
* **android:** check a picked file's name with the server before it's uploaded ([#653](https://github.com/HushOS/HushOS/issues/653)) ([d0c66d4](https://github.com/HushOS/HushOS/commit/d0c66d43222522d9488dd6c20b90109c96b76e15))
* **android:** keep a new folder or upload on screen until its real row is drawn ([#647](https://github.com/HushOS/HushOS/issues/647)) ([1e2b57e](https://github.com/HushOS/HushOS/commit/1e2b57eef091e8572f9c7336a42c2678f38cde45))
* **android:** stop older listings removing a new folder or upload ([#641](https://github.com/HushOS/HushOS/issues/641)) ([34a7170](https://github.com/HushOS/HushOS/commit/34a717054ec24365e8139b4794b8dca5d460d6a3))
* **apps:** never delete for good what someone else put in a folder a save run made ([#656](https://github.com/HushOS/HushOS/issues/656)) ([f9e4b5a](https://github.com/HushOS/HushOS/commit/f9e4b5a75c86368cd599d8f92044070858ff65a6))
* **auth:** accept helium's push server for browser notifications ([12822a8](https://github.com/HushOS/HushOS/commit/12822a87bfc16c681bfaedb28fac604d7d532607))
* **drive:** keep a folder in the trash while its keys change ([#650](https://github.com/HushOS/HushOS/issues/650)) ([70f5738](https://github.com/HushOS/HushOS/commit/70f5738ef89ce1bae42b11ec8ce4a64123685277))
* **drive:** let ordinary actions wait out this tab's own key change ([#655](https://github.com/HushOS/HushOS/issues/655)) ([1d3fca1](https://github.com/HushOS/HushOS/commit/1d3fca1d8f1463255ae9bf956a8e0f73d6a7e751))
* **drive:** refuse a move, restore or share made from an out-of-date copy of an item ([#654](https://github.com/HushOS/HushOS/issues/654)) ([ca5b851](https://github.com/HushOS/HushOS/commit/ca5b85151bc39a9c0d71b2223f38b295e8fdb290))
* **drive:** send each upload from one tab only ([#644](https://github.com/HushOS/HushOS/issues/644)) ([cd05be5](https://github.com/HushOS/HushOS/commit/cd05be57dfda3a418ac530794bcc89d8650d9b6a))
* **drive:** wait for a key change, and ask about a changed file, before refusing a write ([#652](https://github.com/HushOS/HushOS/issues/652)) ([ad53353](https://github.com/HushOS/HushOS/commit/ad53353f0b4d915b45706bf171155954ea09cdaa))
* **drive:** write only once the drive has caught up with the server ([#649](https://github.com/HushOS/HushOS/issues/649)) ([c7a89e2](https://github.com/HushOS/HushOS/commit/c7a89e2dcee688388c6a434c21ba361a0aa6a9f1))
* **ios:** always finish changing the keys after someone's access is stopped ([#657](https://github.com/HushOS/HushOS/issues/657)) ([3677c52](https://github.com/HushOS/HushOS/commit/3677c52d02baf1b07679df167fd6c845af0acf6a))
* **ios:** draw a new folder exactly once through its handover ([#640](https://github.com/HushOS/HushOS/issues/640)) ([a652597](https://github.com/HushOS/HushOS/commit/a652597f6e3818a982473488fb78795142d41184))
* **ios:** finish a sign-out even when the Files app is using the account ([#651](https://github.com/HushOS/HushOS/issues/651)) ([8bed5a6](https://github.com/HushOS/HushOS/commit/8bed5a67f42612ba8d6e196f4e5857ba69ecf088))
* **ios:** offer only real places in Move, and draw a new folder in one place ([#659](https://github.com/HushOS/HushOS/issues/659)) ([4194b00](https://github.com/HushOS/HushOS/commit/4194b00b26754265b411076b4067d5b353e5e39d))
* **ios:** wipe the phone before telling the server at sign-out, and settle background uploads ([#660](https://github.com/HushOS/HushOS/issues/660)) ([acf6285](https://github.com/HushOS/HushOS/commit/acf62850f1ccd86ff35e739878ed01691eafcfb0))
* keep nothing fetched after a sign-out or a family's removal ([#645](https://github.com/HushOS/HushOS/issues/645)) ([b7b7e9b](https://github.com/HushOS/HushOS/commit/b7b7e9b5742b17c5af8e45cb1991b9baf862788b))
* **web:** check keys and trust when they're used, not before a wait ([#662](https://github.com/HushOS/HushOS/issues/662)) ([4d6b586](https://github.com/HushOS/HushOS/commit/4d6b5863d59d7b68d7fb5abb09e3bb9cc036acf8))
* **web:** clear a family off the device when the server stops listing it ([#646](https://github.com/HushOS/HushOS/issues/646)) ([b80c342](https://github.com/HushOS/HushOS/commit/b80c3429dd5e201974c9bf5362b5a8a4e6a3ef34))
* **web:** don't give search and tags a last word before the files are loaded ([#658](https://github.com/HushOS/HushOS/issues/658)) ([e005e13](https://github.com/HushOS/HushOS/commit/e005e13114d51be63bb68165122396ea0191d0db))
* **web:** keep a new folder or upload on screen through its handover ([#638](https://github.com/HushOS/HushOS/issues/638)) ([abfd1a6](https://github.com/HushOS/HushOS/commit/abfd1a69e8f4dbf42d0c2071a13645bb215b5b4f))
* **web:** keep what one session began out of the next ([#661](https://github.com/HushOS/HushOS/issues/661)) ([8dc214a](https://github.com/HushOS/HushOS/commit/8dc214a83ce77811f00d142ae8426b5963e06f87))

## [1.15.0](https://github.com/HushOS/HushOS/compare/v1.14.0...v1.15.0) (2026-12-15)


### Features

* **client:** draw the drive from the device first ([#613](https://github.com/HushOS/HushOS/issues/613)) ([f4e1b8e](https://github.com/HushOS/HushOS/commit/f4e1b8e1f19cf14b5e9c0b5ed38a827312d12ef0))
* **client:** mark when the drive's first rows are on screen ([#612](https://github.com/HushOS/HushOS/issues/612)) ([5d20c73](https://github.com/HushOS/HushOS/commit/5d20c73f91b9bfa110bc76d9358aefa6539946fc))
* **client:** open rows in batches and keep background work out of the way ([#617](https://github.com/HushOS/HushOS/issues/617)) ([9452049](https://github.com/HushOS/HushOS/commit/945204932e0e022fd27009e08be4e45aba2834bb))
* **ios:** build the catalogue from the shared crate's feed ([#611](https://github.com/HushOS/HushOS/issues/611)) ([9a3ce1c](https://github.com/HushOS/HushOS/commit/9a3ce1cdde090544e3c835fad01f4dd725240053))
* **macos:** put families' folders in Finder ([#598](https://github.com/HushOS/HushOS/issues/598)) ([4b259d9](https://github.com/HushOS/HushOS/commit/4b259d97786a879da0c2dd5d05b3d18d848e6587))
* **mobile:** load Account's figures once the drive opens ([#609](https://github.com/HushOS/HushOS/issues/609)) ([8889165](https://github.com/HushOS/HushOS/commit/8889165e4ab5323ab375c9d5b1e80ce32f56a575))
* **web:** draw the drive before any network request ([#615](https://github.com/HushOS/HushOS/issues/615)) ([5082901](https://github.com/HushOS/HushOS/commit/5082901040f90d0f7ee084763c7d6597e7aba836))


### Bug fixes

* **android:** write nothing after a wipe, hold links for the session, and keep feed changes a write consumed ([#624](https://github.com/HushOS/HushOS/issues/624)) ([69b4052](https://github.com/HushOS/HushOS/commit/69b405241b1a095d32ed45c6eb1ff0fade9e7364))
* **client:** judge a cut-off first sync by the server, not the clock ([#606](https://github.com/HushOS/HushOS/issues/606)) ([ae57cab](https://github.com/HushOS/HushOS/commit/ae57cab8128581143a700f56772c8ad7e60dedc8))
* **db:** refuse changes to a file whose upload has not finished ([#602](https://github.com/HushOS/HushOS/issues/602)) ([3e28d45](https://github.com/HushOS/HushOS/commit/3e28d45ca5211d6dfd13c4a03795cbbd9f0216c9))
* **drive:** let a key change finish while a new file is uploading ([#604](https://github.com/HushOS/HushOS/issues/604)) ([f5f5182](https://github.com/HushOS/HushOS/commit/f5f518283535a26f78750388a584423f21e3e3dc))
* **drive:** show a family's sharing choice as it saves ([#600](https://github.com/HushOS/HushOS/issues/600)) ([cc34fc4](https://github.com/HushOS/HushOS/commit/cc34fc4fa9bb270bd09cb8d32766240553dbca1a))
* **ios:** close the drive when another process ends the session, and stop a replaced vault ([#621](https://github.com/HushOS/HushOS/issues/621)) ([4d3de6d](https://github.com/HushOS/HushOS/commit/4d3de6de6795d28bcd4699201073936157d27e23))
* **ios:** keep pending folders and uploads in step with the queue and the account ([#627](https://github.com/HushOS/HushOS/issues/627)) ([30ef701](https://github.com/HushOS/HushOS/commit/30ef70153706a7c79017c9ba4487f599b43cc4c9))
* **ios:** relist interrupted and trashed folders in the move picker, and keep recovery inside a share ([#622](https://github.com/HushOS/HushOS/issues/622)) ([6eccc85](https://github.com/HushOS/HushOS/commit/6eccc85aabca67cd2c926547ca9eb1988def810a))
* **ios:** stop Recent spinning a core on a large drive ([#608](https://github.com/HushOS/HushOS/issues/608)) ([71b764d](https://github.com/HushOS/HushOS/commit/71b764d3fd9aef8fce08f6290dca055705860467))
* **macos:** call the personal Finder location "My files" ([#605](https://github.com/HushOS/HushOS/issues/605)) ([f5f0b00](https://github.com/HushOS/HushOS/commit/f5f0b000915e20c3ff4f8e09ca2599034a9d47d1))
* **web:** check a tar.gz's end with fflate where the runtime's inflater takes trailing bytes ([#616](https://github.com/HushOS/HushOS/issues/616)) ([7cb6e60](https://github.com/HushOS/HushOS/commit/7cb6e60ac118db52b9dfc1e54b8f9a1a96c664a9))
* **web:** keep unsettled rows out of selection and previews, and reopen rows a broken pull left ([#619](https://github.com/HushOS/HushOS/issues/619)) ([4a3c2b2](https://github.com/HushOS/HushOS/commit/4a3c2b2b940b846335290348f6c4da90e9977841))
* **web:** let search index the phone apps page ([#614](https://github.com/HushOS/HushOS/issues/614)) ([452c93e](https://github.com/HushOS/HushOS/commit/452c93e5f959b92333e9651bdf4e97387be531b0))
* **web:** show the Markdown preview beside the source from 768px ([#603](https://github.com/HushOS/HushOS/issues/603)) ([75bd0b8](https://github.com/HushOS/HushOS/commit/75bd0b87adadfe7d50499344e67fb5f4b7b01ec4))
* **web:** versions, busy trash batches and key-change queue bugs behind flaky specs ([#626](https://github.com/HushOS/HushOS/issues/626)) ([cb56440](https://github.com/HushOS/HushOS/commit/cb564400b269e2bda02e4e5b8c5bad471cd28558))


### Performance

* **android:** show new folders and uploads at once, and skip the epoch request on your own drive ([#628](https://github.com/HushOS/HushOS/issues/628)) ([f2295d6](https://github.com/HushOS/HushOS/commit/f2295d604bf683bf89a64f4cdc2cdd83860317c8))
* **ios:** mark opening the drive and listing a folder for Instruments ([#607](https://github.com/HushOS/HushOS/issues/607)) ([0f4bb30](https://github.com/HushOS/HushOS/commit/0f4bb30fe34a503e0994e6dcb2d83c75fd195ede))
* **ios:** show new folders and uploads at once, and skip the epoch request on your own drive ([#623](https://github.com/HushOS/HushOS/issues/623)) ([87abec2](https://github.com/HushOS/HushOS/commit/87abec205ddfa0bc186151b250c623e9b8bb691c))
* **web:** show new folders and uploads at once, and create a folder in one round trip ([#625](https://github.com/HushOS/HushOS/issues/625)) ([f0317a2](https://github.com/HushOS/HushOS/commit/f0317a20667c982afb22217ffbfdc1ebfbd0776c))

## [1.14.0](https://github.com/HushOS/HushOS/compare/v1.13.0...v1.14.0) (2026-12-04)


### Features

* **drive:** put the family at the top of Files on the phones ([#587](https://github.com/HushOS/HushOS/issues/587)) ([8744f24](https://github.com/HushOS/HushOS/commit/8744f246d59f61644171a0e6f2c614276ce1d3bb))
* **macos:** add a Mac app with HushOS in Finder, read only ([#584](https://github.com/HushOS/HushOS/issues/584)) ([febac83](https://github.com/HushOS/HushOS/commit/febac838159970451942937515417d10a310e302))
* **macos:** keep Finder up to date while the Mac app is closed ([#593](https://github.com/HushOS/HushOS/issues/593)) ([7499b38](https://github.com/HushOS/HushOS/commit/7499b3861c055aaa01d703545baf7e6c62beab10))
* **macos:** save from Finder, so the HushOS folder syncs both ways ([#588](https://github.com/HushOS/HushOS/issues/588)) ([8584a7a](https://github.com/HushOS/HushOS/commit/8584a7a7e75a36ecbbad7e6e514dcd1d5b66887d))
* **push:** let the relay tell a Mac that its HushOS folder changed ([#590](https://github.com/HushOS/HushOS/issues/590)) ([90fe1e5](https://github.com/HushOS/HushOS/commit/90fe1e5f0adc5419d03893774471d350a16af9cd))
* **push:** say what Apple and Google refuse pushes for ([#594](https://github.com/HushOS/HushOS/issues/594)) ([9e29e68](https://github.com/HushOS/HushOS/commit/9e29e684bc4f41ee1bbb4084118d992b23e52a1d))


### Bug fixes

* **auth:** say the right day for a device used just after midnight ([#586](https://github.com/HushOS/HushOS/issues/586)) ([41e7194](https://github.com/HushOS/HushOS/commit/41e7194c75bc6ef978e1588bf2e5d1a88471316f))
* **auth:** say the right day in two-step sign-in just after midnight ([#589](https://github.com/HushOS/HushOS/issues/589)) ([120e0ac](https://github.com/HushOS/HushOS/commit/120e0acb7a57646db003c46a48e2a4730072ed6b))
* **drive:** never hand out the version before a save ([#583](https://github.com/HushOS/HushOS/issues/583)) ([1133fca](https://github.com/HushOS/HushOS/commit/1133fcac757d2e8a978c0c25ee17c38454f13489))
* **ios:** stop a tapped notification from crashing the app ([#591](https://github.com/HushOS/HushOS/issues/591)) ([089e346](https://github.com/HushOS/HushOS/commit/089e3463712b46fe3ba6df24626021ec2e3589e6))
* **push:** send a push for a folder at normal priority ([#595](https://github.com/HushOS/HushOS/issues/595)) ([d79509a](https://github.com/HushOS/HushOS/commit/d79509a2f484b6970eb3ee54d54712b0987cbdbb))

## [1.13.0](https://github.com/HushOS/HushOS/compare/v1.12.0...v1.13.0) (2026-12-03)


### Features

* **apps:** browse and extract tar and tar.gz on the web, iPhone and Android ([#525](https://github.com/HushOS/HushOS/issues/525)) ([8eb5dc6](https://github.com/HushOS/HushOS/commit/8eb5dc62418ba911053178aeb49e4b6e774c574f))
* **apps:** compress a selection into a zip on the web, iPhone and Android ([#529](https://github.com/HushOS/HushOS/issues/529)) ([3df9eb4](https://github.com/HushOS/HushOS/commit/3df9eb401d6d91a2628d93188c1f721c744e00e2))
* **apps:** convert images on the web, iPhone and Android ([#524](https://github.com/HushOS/HushOS/issues/524)) ([4ad93c8](https://github.com/HushOS/HushOS/commit/4ad93c8c04982b9e0e8e9d08f5c956b6c4e45639))
* **apps:** edit CSV and TSV files as a table on the web, iPhone and Android ([#526](https://github.com/HushOS/HushOS/issues/526)) ([32a30e6](https://github.com/HushOS/HushOS/commit/32a30e6871983f08e384714d5297a4e4d110f3f9))
* **apps:** edit images on the web, iPhone and Android ([#542](https://github.com/HushOS/HushOS/issues/542)) ([9ce4381](https://github.com/HushOS/HushOS/commit/9ce4381d4070e6eac8ad0ae15524c8f79a709572))
* **apps:** keep family files on the phone ([#563](https://github.com/HushOS/HushOS/issues/563)) ([30ded9a](https://github.com/HushOS/HushOS/commit/30ded9a137ab7545e9396e1e2235b6f1238130f3))
* **apps:** keep one version per editing session ([#518](https://github.com/HushOS/HushOS/issues/518)) ([7eac6df](https://github.com/HushOS/HushOS/commit/7eac6df1d776ce64d407d4f44b57fd14c5fb4273))
* **apps:** share a copy without location and camera details on the web, iPhone and Android ([#541](https://github.com/HushOS/HushOS/issues/541)) ([5db3650](https://github.com/HushOS/HushOS/commit/5db36504192b2a07c9d61fd9570636db5ddc8af3))
* **apps:** swipe between files in the viewer on every client ([#538](https://github.com/HushOS/HushOS/issues/538)) ([377feb4](https://github.com/HushOS/HushOS/commit/377feb40065778d457de2632fde37dcc1433b6a8))
* **drive:** add to a folder shared with you, on the web ([#562](https://github.com/HushOS/HushOS/issues/562)) ([11a4e28](https://github.com/HushOS/HushOS/commit/11a4e2859698ff4db6e1593b6c1ddbe2ed84743c))
* **drive:** decide what a folder offers in one place on every client ([#531](https://github.com/HushOS/HushOS/issues/531)) ([7b8c95c](https://github.com/HushOS/HushOS/commit/7b8c95cb025006de31cb128689bae5f4fb833e30))
* **drive:** decide what every file list offers from the capability table ([#543](https://github.com/HushOS/HushOS/issues/543)) ([c6a998e](https://github.com/HushOS/HushOS/commit/c6a998ec7a6783345da01296f04c0118b38e5f9e))
* **drive:** find family folders' files in search and Recent on every client ([#536](https://github.com/HushOS/HushOS/issues/536)) ([6d40732](https://github.com/HushOS/HushOS/commit/6d40732b2041eb7bafb013cedd957ae714a949bd))
* **drive:** save an edited motion photo as a new picture beside it ([#574](https://github.com/HushOS/HushOS/issues/574)) ([5db7ca4](https://github.com/HushOS/HushOS/commit/5db7ca4235b5243d596e65e1cd2dbecc3edbb31a))
* **drive:** show a photo's details and location in Info ([#565](https://github.com/HushOS/HushOS/issues/565)) ([7668429](https://github.com/HushOS/HushOS/commit/766842957ab7b20b1cd5bbadcca3c5ca22007327))
* **drive:** sort folders by kind on every client ([#535](https://github.com/HushOS/HushOS/issues/535)) ([948fb32](https://github.com/HushOS/HushOS/commit/948fb32a47b63eee82411be206c43419832bda79))
* **drive:** tag files in family folders on every client ([#539](https://github.com/HushOS/HushOS/issues/539)) ([31316b8](https://github.com/HushOS/HushOS/commit/31316b86d702667d4663a323dde4f77ad3d5b5d1))
* **drive:** use one Trash for My files and family folders ([#560](https://github.com/HushOS/HushOS/issues/560)) ([694d790](https://github.com/HushOS/HushOS/commit/694d79042fad7a3c512a0c22b59c0c6532fabb5a))
* **editor:** add, move and delete table rows and columns in place ([#551](https://github.com/HushOS/HushOS/issues/551)) ([bffe67c](https://github.com/HushOS/HushOS/commit/bffe67cf39239ea734101f1f4e5871d0b0b15628))
* **editor:** keep a crop's shape with Shift, or type any ratio ([#568](https://github.com/HushOS/HushOS/issues/568)) ([b049531](https://github.com/HushOS/HushOS/commit/b04953181d3c8612bf53437f20081b5c960e5d03))
* **editor:** make removing a photo's location and camera details an option ([#558](https://github.com/HushOS/HushOS/issues/558)) ([c179b48](https://github.com/HushOS/HushOS/commit/c179b48819152abf8ce999b974e845c49f45ba75))
* **editor:** move, change, turn and reorder marks on an image ([#564](https://github.com/HushOS/HushOS/issues/564)) ([1a0be11](https://github.com/HushOS/HushOS/commit/1a0be114a7081ba8f2c3c6361c9730cdc031266d))
* **groups:** let a family invitation's manager role apply when they're let in ([#540](https://github.com/HushOS/HushOS/issues/540)) ([2576469](https://github.com/HushOS/HushOS/commit/2576469c8c9d6d6eeb9fe067497f2b6e7e80493e))
* **groups:** let family managers allow sharing from family folders ([#544](https://github.com/HushOS/HushOS/issues/544)) ([8083342](https://github.com/HushOS/HushOS/commit/8083342093840f962a533e6afb926cf65b1267f1))
* **web:** answer the price, family and competitor questions AI search asks ([#527](https://github.com/HushOS/HushOS/issues/527)) ([595f92a](https://github.com/HushOS/HushOS/commit/595f92a9bbb32fd21e55ffbe4aa5cb246d9bbfef))
* **web:** paste files and pictures into a folder ([#576](https://github.com/HushOS/HushOS/issues/576)) ([e9c2334](https://github.com/HushOS/HushOS/commit/e9c2334c9e597f845739edd9920609fa4412919a))


### Bug fixes

* **apps:** clear the follow-ups left by the family folder reviews ([#572](https://github.com/HushOS/HushOS/issues/572)) ([5ceeb19](https://github.com/HushOS/HushOS/commit/5ceeb19ca1f15c4ec97f2c5d96b59590874d59e9))
* **apps:** close the last findings of the phone follow-ups' review ([#578](https://github.com/HushOS/HushOS/issues/578)) ([cbf6d30](https://github.com/HushOS/HushOS/commit/cbf6d30267d17dc67f9df64f0ac4352858d8fa79))
* **apps:** close the PDF tools follow-ups from [#472](https://github.com/HushOS/HushOS/issues/472) ([#522](https://github.com/HushOS/HushOS/issues/522)) ([db936df](https://github.com/HushOS/HushOS/commit/db936df0cc035fe294002299065c4bc5f8f6ff05))
* **apps:** keep "Not verified" in view, whatever the writer is called ([#570](https://github.com/HushOS/HushOS/issues/570)) ([41f0720](https://github.com/HushOS/HushOS/commit/41f0720665599a163fa4f8f29d28261351e3aa60))
* **apps:** keep a deleted folder's files out of Recent and search ([#550](https://github.com/HushOS/HushOS/issues/550)) ([6cc78d8](https://github.com/HushOS/HushOS/commit/6cc78d816ecaf76a8cd76a0efa00e735317f12a2))
* **apps:** keep one damaged item from blocking its folder ([#566](https://github.com/HushOS/HushOS/issues/566)) ([c7a7cd3](https://github.com/HushOS/HushOS/commit/c7a7cd3b841cfc9ed2f1b9749aced486e6c6d4d0))
* **apps:** never use what the app is sent as a file path ([#561](https://github.com/HushOS/HushOS/issues/561)) ([84b5587](https://github.com/HushOS/HushOS/commit/84b5587415c8f1094b27e1b21de40ac146413b5b))
* **crypto:** refuse a family folder's documents alike in both twins ([#546](https://github.com/HushOS/HushOS/issues/546)) ([98aa0b8](https://github.com/HushOS/HushOS/commit/98aa0b804a641a73098b129353176e78b9eff3ab))
* **crypto:** send upload parts without holding the worker's queue ([#528](https://github.com/HushOS/HushOS/issues/528)) ([bfbe860](https://github.com/HushOS/HushOS/commit/bfbe86025d1daf048ff9db84bfd40fc2bac3851e))
* **db:** ask the time after waiting for a lock, not before ([#577](https://github.com/HushOS/HushOS/issues/577)) ([78777bc](https://github.com/HushOS/HushOS/commit/78777bc64fdcf1c0f11d39b3edbcdb82c86f7ca7))
* **db:** end a change feed at the workspace's newest change ([#552](https://github.com/HushOS/HushOS/issues/552)) ([defc719](https://github.com/HushOS/HushOS/commit/defc719acf4d25537bdb21886c8fcb951a8c9b25))
* **drive:** ask again before an upload publishes or a move deletes ([#569](https://github.com/HushOS/HushOS/issues/569)) ([2fd719b](https://github.com/HushOS/HushOS/commit/2fd719ba6f5f7afaa6679dc21ded6e8376d75f16))
* **drive:** copy only a JPEG's own colour profile into One PDF ([#571](https://github.com/HushOS/HushOS/issues/571)) ([b101705](https://github.com/HushOS/HushOS/commit/b101705db0ccd9e78004f822c0660619d7b59b7a))
* **drive:** keep what was moved out of a folder deleted forever ([#553](https://github.com/HushOS/HushOS/issues/553)) ([ca1ffc4](https://github.com/HushOS/HushOS/commit/ca1ffc48ec3ed8aec915fbfe83f54e57529ae584))
* **ios:** keep a test's sign-out from ending other suites' work ([#557](https://github.com/HushOS/HushOS/issues/557)) ([2d4f263](https://github.com/HushOS/HushOS/commit/2d4f2636136ab508e07cb6e4b8daf9dee7170d5d))
* **ios:** make the family invite a short sheet and keep refusals on screen ([#556](https://github.com/HushOS/HushOS/issues/556)) ([fd8eb98](https://github.com/HushOS/HushOS/commit/fd8eb989d945212f8613d3d0db88bfbedf7bf114))
* **ios:** require whats-new under supersede and say how to correct it ([#523](https://github.com/HushOS/HushOS/issues/523)) ([ffe323b](https://github.com/HushOS/HushOS/commit/ffe323b09f73b2625280daa4899bf9a2f0a3ab5a))
* **web:** clear the follow-ups left by the family folder reviews ([#567](https://github.com/HushOS/HushOS/issues/567)) ([d6b5761](https://github.com/HushOS/HushOS/commit/d6b57615493c03ef9bf9b9c3ec6bfad203a8d747))
* **web:** refuse a tar.gz whose deflate data zlib refuses ([#547](https://github.com/HushOS/HushOS/issues/547)) ([dfd258e](https://github.com/HushOS/HushOS/commit/dfd258e4ba563126d65505455c79dde8cb09a93a))
* **web:** seed /pricing's catalogue from home even without a personal price ([#537](https://github.com/HushOS/HushOS/issues/537)) ([7cbb662](https://github.com/HushOS/HushOS/commit/7cbb66227869922b0bdd82c4f377634d024b6c9c))


### Performance

* **web:** stream the home page's price line instead of awaiting it ([#534](https://github.com/HushOS/HushOS/issues/534)) ([9acceb4](https://github.com/HushOS/HushOS/commit/9acceb474dad085eb7171bc20aef7457dc820a19))

## [1.12.0](https://github.com/HushOS/HushOS/compare/v1.11.0...v1.12.0) (2026-12-01)


### Features

* **jobs:** announce each release to IndexNow from the worker ([#515](https://github.com/HushOS/HushOS/issues/515)) ([1872d6b](https://github.com/HushOS/HushOS/commit/1872d6bda30097ac0a36cc801e21b48c4b7093aa))


### Bug fixes

* **auth:** track the notices and pushes a request leaves running after its reply ([#505](https://github.com/HushOS/HushOS/issues/505)) ([93184ea](https://github.com/HushOS/HushOS/commit/93184ea7dc0e222dd7f19f12a03aaff7aeafb5c3))
* drop the password hint from link settings on every client ([#517](https://github.com/HushOS/HushOS/issues/517)) ([bffc9df](https://github.com/HushOS/HushOS/commit/bffc9df67b1f43615c7685678f2de58ce8823008))
* **jobs:** keep IndexNow's one run per release through rollouts ([#516](https://github.com/HushOS/HushOS/issues/516)) ([8b08637](https://github.com/HushOS/HushOS/commit/8b08637509c86e6e02a49a7f82ded5e56a99b123))
* **web:** keep share links out of search and date the sitemap ([#513](https://github.com/HushOS/HushOS/issues/513)) ([a3d734e](https://github.com/HushOS/HushOS/commit/a3d734e38fed996eb0d59a03d13b74721e5e3f1b))

## [1.11.0](https://github.com/HushOS/HushOS/compare/v1.10.0...v1.11.0) (2026-12-01)


### Features

* **apps:** rename a family folder, on the web, iPhone and Android ([#492](https://github.com/HushOS/HushOS/issues/492)) ([95a968f](https://github.com/HushOS/HushOS/commit/95a968f33c03b8e1f7b57dec09210f73596ba36b))
* **apps:** rename the family on iPhone and Android ([#500](https://github.com/HushOS/HushOS/issues/500)) ([d6e6e93](https://github.com/HushOS/HushOS/commit/d6e6e9318de9e2f6fddb7ed653ae99b6788a57a5))
* **apps:** stream each file when extracting a zip, on the web, iPhone and Android ([#488](https://github.com/HushOS/HushOS/issues/488)) ([d3bdb06](https://github.com/HushOS/HushOS/commit/d3bdb06593fbefd3fb5341a6ffc0cee14d635e67))
* **auth:** keep sessions for thirty days unused and ninety at most ([#487](https://github.com/HushOS/HushOS/issues/487)) ([9535bfd](https://github.com/HushOS/HushOS/commit/9535bfd8416741e2956f0bf60111d81ec89120a8))
* **ios:** delete a family folder on iPhone ([#503](https://github.com/HushOS/HushOS/issues/503)) ([198bff0](https://github.com/HushOS/HushOS/commit/198bff0a9fc4dfbefb8bc2936cb99638d959808b))
* turn notifications on by default on self-hosted servers ([#502](https://github.com/HushOS/HushOS/issues/502)) ([a502566](https://github.com/HushOS/HushOS/commit/a502566de1a22fd2ab43c6ae4bba9175b5454682))
* **web:** give the family's folders the family's own address ([#496](https://github.com/HushOS/HushOS/issues/496)) ([b2c653e](https://github.com/HushOS/HushOS/commit/b2c653e7bb2ab1e4bdebadf21998f5cea2b91406))


### Bug fixes

* **android:** keep what a kept family call came to until it is read ([#485](https://github.com/HushOS/HushOS/issues/485)) ([123e1c6](https://github.com/HushOS/HushOS/commit/123e1c69dbc6d8d83010d71b227c54383d3d5391))
* **apps:** drop the family lines that repeat the obvious, and tidy the family page header ([#491](https://github.com/HushOS/HushOS/issues/491)) ([470629b](https://github.com/HushOS/HushOS/commit/470629b72152faa8ca6edc2db5fc95546f780b3f))
* **apps:** stop a slow upload at once and close the streamed extraction gaps ([#501](https://github.com/HushOS/HushOS/issues/501)) ([5496f83](https://github.com/HushOS/HushOS/commit/5496f83d9715383034400572ad2d5c87721ba72d))
* **web:** draw a public page's header from the session, not the cookie ([#486](https://github.com/HushOS/HushOS/issues/486)) ([0f20527](https://github.com/HushOS/HushOS/commit/0f20527d2095699df9201432d235facab7850187))
* **web:** find the site's screenshots again after the move into components/site ([e5a1c69](https://github.com/HushOS/HushOS/commit/e5a1c69288097a6393c84af5ac1801b89ea39f7c))
* **web:** refuse renaming a family folder a sync has let go of ([#498](https://github.com/HushOS/HushOS/issues/498)) ([5c4ddad](https://github.com/HushOS/HushOS/commit/5c4ddadc79e64b6e15a2d55604771ab51ba340f6))


### Performance

* **apps:** ask for a family change's reads together, and the members' keys once ([#489](https://github.com/HushOS/HushOS/issues/489)) ([3448a9f](https://github.com/HushOS/HushOS/commit/3448a9f1c29063e2ec5a5da5c19c8b7c3033eda4))
* **groups:** seal only the grants a full roster call carries ([#484](https://github.com/HushOS/HushOS/issues/484)) ([3e22d31](https://github.com/HushOS/HushOS/commit/3e22d31becc88554a9b068e5c7da5e992a3e73dc))

## [1.10.0](https://github.com/HushOS/HushOS/compare/v1.9.0...v1.10.0) (2026-11-29)


### Features

* **apps:** edit text and code files, on the web, iPhone and Android ([#455](https://github.com/HushOS/HushOS/issues/455)) ([8c30d42](https://github.com/HushOS/HushOS/commit/8c30d42e1c2dca06af9426e640a1fd77c7819888))
* **apps:** edit the pages of PDFs, on the web, iPhone and Android ([#472](https://github.com/HushOS/HushOS/issues/472)) ([80c32dc](https://github.com/HushOS/HushOS/commit/80c32dcf1c0e0cac222ec92a3d0535a4d86f491d))
* **apps:** edit UTF-16, byte-order-marked and CRLF text, with a Markdown preview, on the web, iPhone and Android ([#458](https://github.com/HushOS/HushOS/issues/458)) ([3450039](https://github.com/HushOS/HushOS/commit/3450039c46ea99853f7a1bce78596c24999bbb04))
* **apps:** extract a zip into a new folder, on the web, iPhone and Android ([#473](https://github.com/HushOS/HushOS/issues/473)) ([15d21ba](https://github.com/HushOS/HushOS/commit/15d21ba55bcc442f82d33252086750d8b89d9d67))
* **apps:** follow typing and scroll in the Markdown preview, draw Mermaid on the web, side by side on wide phones ([#464](https://github.com/HushOS/HushOS/issues/464)) ([e214a64](https://github.com/HushOS/HushOS/commit/e214a64b44158cf6d5dbeb84b018ee1079d77b40))
* **apps:** keep sealed drafts of unsaved text, on the web, iPhone and Android ([#465](https://github.com/HushOS/HushOS/issues/465)) ([75fa4db](https://github.com/HushOS/HushOS/commit/75fa4db6f59487771ae245ebe6ec1cba65a84e54))
* **apps:** make family folders from iPhone and Android ([#474](https://github.com/HushOS/HushOS/issues/474)) ([af5d183](https://github.com/HushOS/HushOS/commit/af5d18344dacaf3dcfccdce8de3bbe4147dc3f23))
* **apps:** make one PDF from a selection of images, on the web, iPhone and Android ([#463](https://github.com/HushOS/HushOS/issues/463)) ([1322bca](https://github.com/HushOS/HushOS/commit/1322bca4ac87891c31892f915d8e49436418c101))
* **apps:** start the second step on the usual way, with ten device requests a day and the prompt's rows on every client ([#452](https://github.com/HushOS/HushOS/issues/452)) ([b70ae3d](https://github.com/HushOS/HushOS/commit/b70ae3db40c9a3c743cfdf5f47acff14c4a1d0bd))
* **auth:** offer two-step sign-in on every server ([#480](https://github.com/HushOS/HushOS/issues/480)) ([eb1ee6b](https://github.com/HushOS/HushOS/commit/eb1ee6bc1f1be7958465eccdfa083d8d2117a7e4))


### Bug fixes

* **groups:** batch roster grants past 256 on the web, core and phones ([#477](https://github.com/HushOS/HushOS/issues/477)) ([457be98](https://github.com/HushOS/HushOS/commit/457be9834025e7a863a87908a46e095ecd2561ae))
* **web:** keep the AWS SDK out of the server bundle ([#460](https://github.com/HushOS/HushOS/issues/460)) ([d6ea254](https://github.com/HushOS/HushOS/commit/d6ea2546b7d0c3caed5fd63fb71e4a5f6aac0482))
* **web:** ring the item the keyboard highlights in menus, selects and lists ([#454](https://github.com/HushOS/HushOS/issues/454)) ([9125ba4](https://github.com/HushOS/HushOS/commit/9125ba40e730829483d7d447106eec6b555a9aaf))
* **web:** run the built server's modules in source order ([#462](https://github.com/HushOS/HushOS/issues/462)) ([8d620fe](https://github.com/HushOS/HushOS/commit/8d620fea4499c1b1135e2415dd8653bbae2b036f))
* **web:** show the other sign-in ways as full-width buttons ([#479](https://github.com/HushOS/HushOS/issues/479)) ([4026583](https://github.com/HushOS/HushOS/commit/4026583f3a4170fda489f9c295f2a8b3310468ac))

## [1.9.0](https://github.com/HushOS/HushOS/compare/v1.8.0...v1.9.0) (2026-11-18)


### Features

* **apps:** browse zip archives in the viewer, on the web, iPhone and Android ([#450](https://github.com/HushOS/HushOS/issues/450)) ([546560d](https://github.com/HushOS/HushOS/commit/546560dc63764e489717b903b096c7f40dd3e9f7))
* **apps:** draw the HushOS mark in QR codes on iPhone and Android ([#445](https://github.com/HushOS/HushOS/issues/445)) ([5b19ea0](https://github.com/HushOS/HushOS/commit/5b19ea0e5b5618f34d45bcf2f13d9a2f796d891d))
* **apps:** run file tools under one harness with a range reader, watchdog and budget ([#442](https://github.com/HushOS/HushOS/issues/442)) ([de6b794](https://github.com/HushOS/HushOS/commit/de6b7946ba414790661a5e3dc4b732056f1c06e9))
* **apps:** save file-tool results into Drive with a run journal, on the web, iPhone and Android ([#451](https://github.com/HushOS/HushOS/issues/451)) ([32fbf65](https://github.com/HushOS/HushOS/commit/32fbf65547aa807da90184d6ba833d559c87d7b2))


### Bug fixes

* **android:** read every approval QR code the camera sees ([#446](https://github.com/HushOS/HushOS/issues/446)) ([e766586](https://github.com/HushOS/HushOS/commit/e7665869be142b7f3f5c178af13fb7346b3b07c5))
* **ios:** run background task launch handlers on the main queue ([#449](https://github.com/HushOS/HushOS/issues/449)) ([07d1dd4](https://github.com/HushOS/HushOS/commit/07d1dd40070886a81b1956df9c5370b214fb26ba))


### Performance

* **apps:** draw only the rows near the screen in a Drive folder ([#448](https://github.com/HushOS/HushOS/issues/448)) ([a44516a](https://github.com/HushOS/HushOS/commit/a44516a4b22e604e4e8ca3c6f521a6fd5ede9254))
* **apps:** open the drive in fewer round trips on the web, iPhone and Android ([#447](https://github.com/HushOS/HushOS/issues/447)) ([85f1112](https://github.com/HushOS/HushOS/commit/85f111271d148eb062f51b46a6bbf74242f6958d))

## [1.8.0](https://github.com/HushOS/HushOS/compare/v1.7.0...v1.8.0) (2026-11-16)


### Features

* **apps:** approve a sign-in on another device as a way to confirm, on the web, iPhone and Android ([#426](https://github.com/HushOS/HushOS/issues/426)) ([6f6704b](https://github.com/HushOS/HushOS/commit/6f6704b6655151a605ffa2e1309aec85ab49b304))
* **apps:** drop dialog descriptions that restate, instruct or reassure ([#438](https://github.com/HushOS/HushOS/issues/438)) ([efa3a64](https://github.com/HushOS/HushOS/commit/efa3a64f381ed4c42a2745d30f2fac0791fb411a))
* **web:** cut the family page to what a person needs to choose and act ([#436](https://github.com/HushOS/HushOS/issues/436)) ([6de83d5](https://github.com/HushOS/HushOS/commit/6de83d578dbbbd9014a9451ddd9abd53bff4f0aa))
* **web:** drop the small grey group labels from the command palette ([#439](https://github.com/HushOS/HushOS/issues/439)) ([1f0ee04](https://github.com/HushOS/HushOS/commit/1f0ee04473519f060d19c08d72789303dc439b22))
* **web:** fold Advanced and a family's technical details away as accordions ([#429](https://github.com/HushOS/HushOS/issues/429)) ([1c8e1f4](https://github.com/HushOS/HushOS/commit/1c8e1f4e727414a848c455486b401ccef96b0732))
* **web:** give someone in no family a centred empty state ([#430](https://github.com/HushOS/HushOS/issues/430)) ([020055b](https://github.com/HushOS/HushOS/commit/020055bcfeddecb663b1e5a759bd1ec5c971da99))
* **web:** give the settings pages the full width of the pane ([#427](https://github.com/HushOS/HushOS/issues/427)) ([996a2ac](https://github.com/HushOS/HushOS/commit/996a2accc0c8c3d3df2bf1a2c1405ffe03018093))
* **web:** move the account menu to a full-width row at the foot of the sidebar ([#432](https://github.com/HushOS/HushOS/issues/432)) ([3f3004a](https://github.com/HushOS/HushOS/commit/3f3004a5e72bf91d358c7d55d43ad27e687c8fd2))
* **web:** remove the card of shortcuts shown while the command key is held ([#433](https://github.com/HushOS/HushOS/issues/433)) ([19d44eb](https://github.com/HushOS/HushOS/commit/19d44eba566475ea56569f619cfa3244c1888105))


### Bug fixes

* **web:** let the admin count grid draw its own lines ([#431](https://github.com/HushOS/HushOS/issues/431)) ([fd75912](https://github.com/HushOS/HushOS/commit/fd7591298dc0d330c007bb8f60f70d55332fd658))
* **web:** line the sidebar's account row up with the rows above it ([#440](https://github.com/HushOS/HushOS/issues/440)) ([efd10c8](https://github.com/HushOS/HushOS/commit/efd10c8ac46b7e68ccc04b328c62bd4a3b32d3db))
* **web:** mark a highlighted item with a fill, and make hover show on every surface ([#437](https://github.com/HushOS/HushOS/issues/437)) ([3d5b8f2](https://github.com/HushOS/HushOS/commit/3d5b8f2176e9fd650e7a8ca854b4ec74a006432c))

## [1.7.0](https://github.com/HushOS/HushOS/compare/v1.6.0...v1.7.0) (2026-11-13)


### Features

* **apps:** centre the Account page, line its actions up, and cut it to labels and values ([#425](https://github.com/HushOS/HushOS/issues/425)) ([4a4c573](https://github.com/HushOS/HushOS/commit/4a4c573e234055e995b69d0000bcf6eb71989c6f))
* **apps:** passkeys and security keys as the second step, with a default method, on the web, iPhone and Android ([#424](https://github.com/HushOS/HushOS/issues/424)) ([2e00404](https://github.com/HushOS/HushOS/commit/2e004040324a59cb8db8d03d8d3cedda1cbc03bf))
* **auth:** re-seal two-step secrets on rotation, read the keys from files, and push the step's notices ([#422](https://github.com/HushOS/HushOS/issues/422)) ([ae0d3a4](https://github.com/HushOS/HushOS/commit/ae0d3a441355406beb5a660b314c82e4c77e0bf9))

## [1.6.0](https://github.com/HushOS/HushOS/compare/v1.5.0...v1.6.0) (2026-11-13)


### Features

* **apps:** two-step sign-in on the web, iPhone and Android, behind TWO_STEP_ENABLED ([#419](https://github.com/HushOS/HushOS/issues/419)) ([8e4a30d](https://github.com/HushOS/HushOS/commit/8e4a30d65e2fe22281be42be790dbf964b764499))
* **auth:** ask for the second step at sign-in and before security changes, behind TWO_STEP_ENABLED ([#418](https://github.com/HushOS/HushOS/issues/418)) ([ec8ee11](https://github.com/HushOS/HushOS/commit/ec8ee11073f34c9a1be915575f1f74e789d7f804))
* **db:** add the two-step sign-in tables, session guard and repository ([#416](https://github.com/HushOS/HushOS/issues/416)) ([1d4f513](https://github.com/HushOS/HushOS/commit/1d4f51358627a068d50bb8c5ce67c243413096e2))

## [1.5.0](https://github.com/HushOS/HushOS/compare/v1.4.1...v1.5.0) (2026-11-09)


### Features

* **apps:** ask for notifications once after sign-in, and offer them once on the web ([#398](https://github.com/HushOS/HushOS/issues/398)) ([ea03bc0](https://github.com/HushOS/HushOS/commit/ea03bc0fae7115b3bc4b2306f6990e865c0c9122))
* **web:** one sidebar list with the family as a place, and no top bar on desktop ([#395](https://github.com/HushOS/HushOS/issues/395)) ([e5b6eec](https://github.com/HushOS/HushOS/commit/e5b6eec4ee981458bf5646a08d90928489ba3fd9))


### Bug fixes

* **apps:** draw destructive menu items in one red on iOS ([#391](https://github.com/HushOS/HushOS/issues/391)) ([916e44c](https://github.com/HushOS/HushOS/commit/916e44c04760247a2c6c286af68a4ef8c1c46039))
* **apps:** move between your files and family folders in one step on phones ([#393](https://github.com/HushOS/HushOS/issues/393)) ([911a77d](https://github.com/HushOS/HushOS/commit/911a77d9a03044cc58a347ac13027239fe118486))
* **apps:** stop a moved file showing in the folder it left on Android ([#390](https://github.com/HushOS/HushOS/issues/390)) ([746066e](https://github.com/HushOS/HushOS/commit/746066e1cd143954b97156868ddb04f2c0fd163e))
* **web:** link the family page and its folders both ways, and say what the count means ([#396](https://github.com/HushOS/HushOS/issues/396)) ([b97d3b9](https://github.com/HushOS/HushOS/commit/b97d3b9a4faea20cc74f0e0fce8a3ed8500aaf94))

## [1.4.1](https://github.com/HushOS/HushOS/compare/v1.4.0...v1.4.1) (2026-11-09)


### Bug fixes

* **apps:** drop the explanation under Notifications and the Files line ([#387](https://github.com/HushOS/HushOS/issues/387)) ([ffecd7a](https://github.com/HushOS/HushOS/commit/ffecd7ac523ee56adaa6a6400de7fefb6dffcd7a))

## [1.4.0](https://github.com/HushOS/HushOS/compare/v1.3.0...v1.4.0) (2026-11-09)


### Features

* **apps:** notify phones through the push relay ([#384](https://github.com/HushOS/HushOS/issues/384)) ([2e2ea7d](https://github.com/HushOS/HushOS/commit/2e2ea7d5963b01ae6a8f2cf5c3ac51f6c1812d2e))
* **push:** add the push relay ([#374](https://github.com/HushOS/HushOS/issues/374)) ([4f58a19](https://github.com/HushOS/HushOS/commit/4f58a191025c999af70da344238390e73f12bfa2))
* **push:** serve a page that says what the relay is and keeps ([#378](https://github.com/HushOS/HushOS/issues/378)) ([e27bdff](https://github.com/HushOS/HushOS/commit/e27bdff61c4ecbedb4ab2ee6fc3e8a7dd7e624d9))
* **web:** record notification events and ping devices through the relay, behind a flag ([#375](https://github.com/HushOS/HushOS/issues/375)) ([1f20cbe](https://github.com/HushOS/HushOS/commit/1f20cbeffd531cde17fe9a177d54fede15348b4d))
* **web:** send notifications to browsers with Web Push ([#377](https://github.com/HushOS/HushOS/issues/377)) ([09fccf1](https://github.com/HushOS/HushOS/commit/09fccf1b9cd74f47a359acd1e8048e723276a1a6))


### Bug fixes

* **push:** say plainly that self-hosted servers can use the relay ([#381](https://github.com/HushOS/HushOS/issues/381)) ([95a35d5](https://github.com/HushOS/HushOS/commit/95a35d51091936474e64c25d18faeb475362f006))
* **web:** drop the hint that repeated the password field's label ([#386](https://github.com/HushOS/HushOS/issues/386)) ([4571b88](https://github.com/HushOS/HushOS/commit/4571b88cf49739ed90404ee40be368f710c8314c))

## [1.3.0](https://github.com/HushOS/HushOS/compare/v1.2.0...v1.3.0) (2026-11-08)


### Features

* **drive:** send rotation batches in parts by size ([#366](https://github.com/HushOS/HushOS/issues/366)) ([5ba216e](https://github.com/HushOS/HushOS/commit/5ba216e23e8474ff6b537f0b04122b7fd013d018))
* **web:** declare Drive's key-carrying reads' response schemas ([#358](https://github.com/HushOS/HushOS/issues/358)) ([1f3f55d](https://github.com/HushOS/HushOS/commit/1f3f55d4308ce8d27af4dfd1fdd3ab9a15b2e1fc))
* **web:** declare every admin and system route's response schema ([#365](https://github.com/HushOS/HushOS/issues/365)) ([2b661bc](https://github.com/HushOS/HushOS/commit/2b661bc711e1857112b452ee89252e4242df79e9))
* **web:** declare every billing route's response schema ([#362](https://github.com/HushOS/HushOS/issues/362)) ([00fcfa3](https://github.com/HushOS/HushOS/commit/00fcfa3a97881ed5a37e75b854f48c18d87c74d2))
* **web:** declare every groups and invitations route's response schema ([#363](https://github.com/HushOS/HushOS/issues/363)) ([6b06148](https://github.com/HushOS/HushOS/commit/6b06148c34e52072e3675134f0439dd8f797c6ed))
* **web:** declare every remaining auth route's response schema ([#364](https://github.com/HushOS/HushOS/issues/364)) ([e986a4f](https://github.com/HushOS/HushOS/commit/e986a4fea5799acf4d7a3bfa495aa44d50858e4f))
* **web:** declare every remaining Drive route's response schema ([#360](https://github.com/HushOS/HushOS/issues/360)) ([aef3454](https://github.com/HushOS/HushOS/commit/aef34541c7fb6baa66e3dcf7a934a289f5d1051e))
* **web:** declare the account and session reads' response schemas ([#356](https://github.com/HushOS/HushOS/issues/356)) ([60a4011](https://github.com/HushOS/HushOS/commit/60a4011bcc0b9563d75c4d2aa0924c4130767634))
* **web:** link the roadmap's phone apps to their store listings ([#332](https://github.com/HushOS/HushOS/issues/332)) ([ba296cb](https://github.com/HushOS/HushOS/commit/ba296cb6b5c354968d19f667c9a733aa966fc686))
* **web:** put the store badges and the apps page in the footer ([#336](https://github.com/HushOS/HushOS/issues/336)) ([6da4b85](https://github.com/HushOS/HushOS/commit/6da4b854235df16e0dec981ac17b6a36c1ffa4a7))


### Bug fixes

* **android:** refresh a family's checked members when trust changes ([#349](https://github.com/HushOS/HushOS/issues/349)) ([e74335f](https://github.com/HushOS/HushOS/commit/e74335fb942b0b31c5d7127234b78a0c32fb1766))
* **billing:** rate-limit share emails and coupon lookups, and bound the discount cache ([#355](https://github.com/HushOS/HushOS/issues/355)) ([6db11d1](https://github.com/HushOS/HushOS/commit/6db11d1207b544fb31dfde1e13abc40563443690))
* **drive:** end links a rotation can't carry, on the web as on the phones ([#359](https://github.com/HushOS/HushOS/issues/359)) ([a7ab28b](https://github.com/HushOS/HushOS/commit/a7ab28b57a4788200e7e64d3b7993d871c04e65a))
* **drive:** give a personal drive's owner low epochs too ([#372](https://github.com/HushOS/HushOS/issues/372)) ([955a536](https://github.com/HushOS/HushOS/commit/955a536a87d4817aebd97c7ad1fe3b4a4d0cf310))
* **drive:** give editors epochs that say nothing of the owner's counter ([#370](https://github.com/HushOS/HushOS/issues/370)) ([b1d349a](https://github.com/HushOS/HushOS/commit/b1d349ad002a937b36f3f852ff8ac73091987fb4))
* **drive:** leave nodes made under a re-keyed folder out of a rotation's work ([#371](https://github.com/HushOS/HushOS/issues/371)) ([0737512](https://github.com/HushOS/HushOS/commit/0737512fbce2ea8001a73e46d908b723b96415a2))
* **drive:** serve editors' writes without the owner's change count ([#369](https://github.com/HushOS/HushOS/issues/369)) ([b27dcc0](https://github.com/HushOS/HushOS/commit/b27dcc01b72ae482703646eb9e71ffa7ea334ee6))
* **ios:** read an upload abort's reply as an abort, not a completion ([#361](https://github.com/HushOS/HushOS/issues/361)) ([343f32b](https://github.com/HushOS/HushOS/commit/343f32b92d538978b691c642d1ea5e5d58ab34e5))
* **mobile:** keep the session when the server errors on the session check, as if offline ([#357](https://github.com/HushOS/HushOS/issues/357)) ([0b21d3e](https://github.com/HushOS/HushOS/commit/0b21d3ebc6da5e39869d463c1c8c578f4df19e2d))
* **web:** make the affiliate form editable and check handles as you type ([#341](https://github.com/HushOS/HushOS/issues/341)) ([ee69c5c](https://github.com/HushOS/HushOS/commit/ee69c5c80efbbd0fe57f49e08c30170bad588a2e))
* **web:** never let a CDN keep a missing asset's 404 ([#339](https://github.com/HushOS/HushOS/issues/339)) ([7a896b4](https://github.com/HushOS/HushOS/commit/7a896b48e4f936fde3b7f51f5e87141d43a4f439))
* **web:** put the iPhone first wherever the apps are named ([#337](https://github.com/HushOS/HushOS/issues/337)) ([814f15b](https://github.com/HushOS/HushOS/commit/814f15bb7af5cbda2796c1075b0dda2072bc2110))
* **web:** read every API write under a size cap before anything parses it ([#354](https://github.com/HushOS/HushOS/issues/354)) ([637e676](https://github.com/HushOS/HushOS/commit/637e67690118626b026091c505b17f0d2f9fbb56))

## [1.2.0](https://github.com/HushOS/HushOS/compare/v1.1.2...v1.2.0) (2026-11-07)


### Features

* **apps:** create an account in the phone apps ([#201](https://github.com/HushOS/HushOS/issues/201)) ([de47572](https://github.com/HushOS/HushOS/commit/de4757205093ae8fb402d85cc36f33fb22e10815))
* **apps:** preview Markdown files in the phone apps ([#327](https://github.com/HushOS/HushOS/issues/327)) ([b3dfed5](https://github.com/HushOS/HushOS/commit/b3dfed51327a75aeda1405e273915648f233781e))
* **web:** link HushOS on X from the footer ([#328](https://github.com/HushOS/HushOS/issues/328)) ([240e4f9](https://github.com/HushOS/HushOS/commit/240e4f90b389690b1ef3fe5d9880f2c0ca492187))
* **web:** link the App Store and announce the phone apps ([#322](https://github.com/HushOS/HushOS/issues/322)) ([f14d743](https://github.com/HushOS/HushOS/commit/f14d7430b8d3d0e3d58671f1fc21fbbb6f61a27d))
* **web:** share links for the phone apps with our own card ([#323](https://github.com/HushOS/HushOS/issues/323)) ([de67e0c](https://github.com/HushOS/HushOS/commit/de67e0c7e884c857fd88f0debba5d648898b981f))


### Bug fixes

* **android:** keep ML Kit's component constructors so Scan document opens ([#329](https://github.com/HushOS/HushOS/issues/329)) ([56b4335](https://github.com/HushOS/HushOS/commit/56b4335c2340b687dde1e6e1616a39ade804cc67))
* **apps:** keep the Advanced row to one line ([#325](https://github.com/HushOS/HushOS/issues/325)) ([e310a09](https://github.com/HushOS/HushOS/commit/e310a094cb5f7fd0e1a7710a3913ba5939136629))
* **ios:** put Trash's Delete All where Files and Photos put it ([#324](https://github.com/HushOS/HushOS/issues/324)) ([03e8b49](https://github.com/HushOS/HushOS/commit/03e8b498a4b93ca148ebd3a79f61992910ca4923))
* **web:** never hand a preview to the browser as a page ([#320](https://github.com/HushOS/HushOS/issues/320)) ([6235aaf](https://github.com/HushOS/HushOS/commit/6235aaf8ca6adabccc69a0e2f2e411ec55cc71eb))
* **web:** redirect /ios and /android from the server, and size the phones alike ([#326](https://github.com/HushOS/HushOS/issues/326)) ([2568166](https://github.com/HushOS/HushOS/commit/25681669560d8fb72a304b88c6e7e1ccf7dd746a))
* **web:** show the iPhone as a Pro Max so it stands as tall as the Android phone ([#330](https://github.com/HushOS/HushOS/issues/330)) ([2975d1a](https://github.com/HushOS/HushOS/commit/2975d1a07d3810181296a23b0dd8e767a3ed4891))

## [1.1.2](https://github.com/HushOS/HushOS/compare/v1.1.1...v1.1.2) (2026-11-06)


### Bug fixes

* **ios:** show a password in place, as Settings and the password managers do ([#319](https://github.com/HushOS/HushOS/issues/319)) ([ba38f9a](https://github.com/HushOS/HushOS/commit/ba38f9a7fd8715d86c2fa7ced413a1f34ce15516))
* **ios:** show the cursor while a password is revealed ([#317](https://github.com/HushOS/HushOS/issues/317)) ([22d3eaf](https://github.com/HushOS/HushOS/commit/22d3eaf2db431cb441b13f2ea325f6f1b689dc7e))

## [1.1.1](https://github.com/HushOS/HushOS/compare/v1.1.0...v1.1.1) (2026-11-06)


### Bug fixes

* **android:** keep phones without a portrait screen when scanning arrived ([#314](https://github.com/HushOS/HushOS/issues/314)) ([804eb75](https://github.com/HushOS/HushOS/commit/804eb7572582604537fd9ee7f4360f03fda1e91c))

## [1.1.0](https://github.com/HushOS/HushOS/compare/v1.0.2...v1.1.0) (2026-11-06)


### Features

* **apps:** scan documents to a PDF from the + menu ([#311](https://github.com/HushOS/HushOS/issues/311)) ([e42a0ee](https://github.com/HushOS/HushOS/commit/e42a0ee89ddd98256b041020c9b9b38dc86270bd))

## [1.0.2](https://github.com/HushOS/HushOS/compare/v1.0.1...v1.0.2) (2026-11-05)


### Chores

* release 1.0.2 ([#309](https://github.com/HushOS/HushOS/issues/309)) ([7aa5853](https://github.com/HushOS/HushOS/commit/7aa58533bde0ad114c1b5045c95ec5ffe2b0fd8b))

## [1.0.1](https://github.com/HushOS/HushOS/compare/v1.0.0...v1.0.1) (2026-11-05)


### Bug fixes

* **ios:** pass App Store validation on the first upload ([#306](https://github.com/HushOS/HushOS/issues/306)) ([3059b64](https://github.com/HushOS/HushOS/commit/3059b644ee99a7c3c19c152702721719af6793ae))

## [1.0.0](https://github.com/HushOS/HushOS/compare/v0.15.0...v1.0.0) (2026-11-05)


### Chores

* release 1.0.0 ([#304](https://github.com/HushOS/HushOS/issues/304)) ([14b75fd](https://github.com/HushOS/HushOS/commit/14b75fd8b5a2c05dd356fb719be5dc91671f47ea))

## [0.15.0](https://github.com/HushOS/HushOS/compare/v0.14.0...v0.15.0) (2026-11-05)


### Features

* **groups:** email the last member and pending invitees when a family dissolves ([#198](https://github.com/HushOS/HushOS/issues/198)) ([2e03785](https://github.com/HushOS/HushOS/commit/2e037857e29e2e2b52967b3858abeb2a626c098b))
* **ios:** let managers change roles and hand the organizer role over ([#285](https://github.com/HushOS/HushOS/issues/285)) ([9571862](https://github.com/HushOS/HushOS/commit/9571862edbb0a159ccaa6da079a8109580267563))
* **ios:** show family folders in the Files app ([#282](https://github.com/HushOS/HushOS/issues/282)) ([971467d](https://github.com/HushOS/HushOS/commit/971467d95f467312e47a3c0da0c2dda9b162045f))
* **web:** bring the family plans post to life and link the Android app ([#297](https://github.com/HushOS/HushOS/issues/297)) ([9c407fb](https://github.com/HushOS/HushOS/commit/9c407fb27564b2bdbe26446ca0f201bb8ec82d3d))
* **web:** de-box pricing and size the planner for families ([#292](https://github.com/HushOS/HushOS/issues/292)) ([66f0a7c](https://github.com/HushOS/HushOS/commit/66f0a7c86608106355e8e4b0854bbe104e8eb58f))
* **web:** sign up for a family plan from pricing and find Family in the sidebar ([#211](https://github.com/HushOS/HushOS/issues/211)) ([428001f](https://github.com/HushOS/HushOS/commit/428001ffdd766f8dbc23077b752c477fbe233dbf))


### Bug fixes

* **auth:** mail the right next step when sign-up or recovery can't finish ([#302](https://github.com/HushOS/HushOS/issues/302)) ([0a33a28](https://github.com/HushOS/HushOS/commit/0a33a288c35a5fbdd1d21dc984ead0d1e70273a9))
* **billing:** keep a family to one plan: one open checkout, and a second plan refunded ([#190](https://github.com/HushOS/HushOS/issues/190)) ([ed967f0](https://github.com/HushOS/HushOS/commit/ed967f082c54d2516014f2bbc86e4a46e0dfdfb2))
* **billing:** let a family's charge settle before sending the payer to their bank ([#291](https://github.com/HushOS/HushOS/issues/291)) ([3a06225](https://github.com/HushOS/HushOS/commit/3a0622582c46836586f1d824006f0e3909cb3978))
* **billing:** let one raise fill a family to its limit ([#212](https://github.com/HushOS/HushOS/issues/212)) ([290fbfb](https://github.com/HushOS/HushOS/commit/290fbfbb94de897521ac6783dae2b9921c8f5369))
* **groups:** tell someone holding another person's invitation nothing about the family ([#199](https://github.com/HushOS/HushOS/issues/199)) ([d9c0c38](https://github.com/HushOS/HushOS/commit/d9c0c380dc5f823304a18baa034a1f05216d0c48))
* **web:** balance the two store badges inside their frames ([#300](https://github.com/HushOS/HushOS/issues/300)) ([20b21e0](https://github.com/HushOS/HushOS/commit/20b21e023f4dac4064935d8eb10fe5ba5ee9ff4a))
* **web:** keep the bank confirmation open after a raise that fills the family ([#214](https://github.com/HushOS/HushOS/issues/214)) ([b45a523](https://github.com/HushOS/HushOS/commit/b45a523e612c77a174d6973b9556aa1bbc253c3b))
* **web:** polish the store links and the family post's pictures ([#299](https://github.com/HushOS/HushOS/issues/299)) ([0d0597d](https://github.com/HushOS/HushOS/commit/0d0597ddbccda02032ff244ecea638b7adca6f1c))

## [0.14.0](https://github.com/HushOS/HushOS/compare/v0.13.0...v0.14.0) (2026-11-04)


### Features

* **android:** families in the Files app, the plan read only, and managers' removal and keys ([#266](https://github.com/HushOS/HushOS/issues/266)) ([ff1689a](https://github.com/HushOS/HushOS/commit/ff1689ad7d4d630e9ad894f0bab3bc53f5a6df80))
* **android:** remove members, replace keys and delete family folders ([#281](https://github.com/HushOS/HushOS/issues/281)) ([2c07e99](https://github.com/HushOS/HushOS/commit/2c07e99d406ec1254dfeba2139788333700dcf8a))
* **crypto:** give the native core family removals, key changes and folder deletion ([#279](https://github.com/HushOS/HushOS/issues/279)) ([c4dc0a6](https://github.com/HushOS/HushOS/commit/c4dc0a644a98b17909bfe0fd93a97f4f225d0bfb))
* save to HushOS into a family folder on Android and iOS ([#283](https://github.com/HushOS/HushOS/issues/283)) ([01cd0a8](https://github.com/HushOS/HushOS/commit/01cd0a884988ff9b938f0586b51d1592456a144a))


### Bug fixes

* **android:** files follow-ups ([#288](https://github.com/HushOS/HushOS/issues/288)) ([dc0a6b1](https://github.com/HushOS/HushOS/commit/dc0a6b1dd8d4c2f13f21fde2d41fc7b8f59248b5))
* **android:** keep a handover's staged mark when it's confirmed again ([#287](https://github.com/HushOS/HushOS/issues/287)) ([da09f7c](https://github.com/HushOS/HushOS/commit/da09f7c60a6a78515938b118b4ced574e851561a))
* **android:** land another app's saves of a file newest last ([#274](https://github.com/HushOS/HushOS/issues/274)) ([ce1a460](https://github.com/HushOS/HushOS/commit/ce1a460f7cf16cd3492e38702b3f0ffad747164c))
* **android:** tell a kept role change apart from another for the same person ([#286](https://github.com/HushOS/HushOS/issues/286)) ([0f1fb3a](https://github.com/HushOS/HushOS/commit/0f1fb3a6ff0d6bb52c8830e5b75a35163807bcce))
* **web:** say a removal met a changed family when the person is still in it ([#284](https://github.com/HushOS/HushOS/issues/284)) ([2799207](https://github.com/HushOS/HushOS/commit/2799207d9f8c811c259354f853b8bd9e8218e322))

## [0.13.0](https://github.com/HushOS/HushOS/compare/v0.12.0...v0.13.0) (2026-11-03)


### Features

* **android:** let managers change roles and hand over the organizer role ([#276](https://github.com/HushOS/HushOS/issues/276)) ([d4a78ca](https://github.com/HushOS/HushOS/commit/d4a78ca0066ee2f288afeb3806cadfb1cefb12d5))
* **ios:** invite people to a family and let them in ([#275](https://github.com/HushOS/HushOS/issues/275)) ([d2d5f1e](https://github.com/HushOS/HushOS/commit/d2d5f1ee64c601ca4d89e79c2a14d95faa21f0a7))

## [0.12.0](https://github.com/HushOS/HushOS/compare/v0.11.0...v0.12.0) (2026-11-02)


### Features

* find files by kind in search and drop Home's type chips ([#264](https://github.com/HushOS/HushOS/issues/264)) ([133fff8](https://github.com/HushOS/HushOS/commit/133fff83bf7d14d3979635a172e7f45ff4805a13))
* invite people to a family and let them in from Android ([#265](https://github.com/HushOS/HushOS/issues/265)) ([44cbf5c](https://github.com/HushOS/HushOS/commit/44cbf5cf349d6b622c8cd45585ab2ce01a397411))
* **ios:** leave a family and walk its key changes in the background ([#271](https://github.com/HushOS/HushOS/issues/271)) ([5791910](https://github.com/HushOS/HushOS/commit/5791910beadbca18fcf6fba84576448551a201b8))
* **ios:** publish an unsigned IPA for sideloading ([#272](https://github.com/HushOS/HushOS/issues/272)) ([ab60102](https://github.com/HushOS/HushOS/commit/ab6010251290538d89fe5d1e62f0432261aec000))


### Bug fixes

* **android:** end a landed family upload as uploaded when the family ends ([#268](https://github.com/HushOS/HushOS/issues/268)) ([e5a4ada](https://github.com/HushOS/HushOS/commit/e5a4adaa7d7a260bac2a2bb0419914bb8ce1d4f2))
* **android:** keep a file's contents when another app opens it to append ([#269](https://github.com/HushOS/HushOS/issues/269)) ([749da31](https://github.com/HushOS/HushOS/commit/749da317ba764dbfec05c0526ed764bba6204ae0))

## [0.11.0](https://github.com/HushOS/HushOS/compare/v0.10.0...v0.11.0) (2026-11-02)


### Features

* **android:** adapt the app to foldables and large screens ([#234](https://github.com/HushOS/HushOS/issues/234)) ([fc04537](https://github.com/HushOS/HushOS/commit/fc0453701c4f261aa40a614727cc48124fb86c8d))
* **android:** add contacts without comparing words ([#241](https://github.com/HushOS/HushOS/issues/241)) ([72924b9](https://github.com/HushOS/HushOS/commit/72924b9c7c5bd7f9f93dd766a99ba428f8712e71))
* **android:** finish family uploads in the background ([#251](https://github.com/HushOS/HushOS/issues/251)) ([3e4f8fd](https://github.com/HushOS/HushOS/commit/3e4f8fdeb7f3f69ea3f08f4b5ce2fb14e25285fe))
* **android:** join a family on first use and read its folders ([#247](https://github.com/HushOS/HushOS/issues/247)) ([30cb815](https://github.com/HushOS/HushOS/commit/30cb815ceee3c91282d720d39aa4144637680ec5))
* **android:** leave a family and walk its key changes in the background ([#252](https://github.com/HushOS/HushOS/issues/252)) ([9724a2b](https://github.com/HushOS/HushOS/commit/9724a2b343c566ebc8223c30d3556ad9b8cb3d04))
* **android:** write in family folders ([#249](https://github.com/HushOS/HushOS/issues/249)) ([f71bc56](https://github.com/HushOS/HushOS/commit/f71bc569e0efc2ce135371c6a4cb75db2cfade54))
* **crypto:** accept a family on first use and check it later ([#207](https://github.com/HushOS/HushOS/issues/207)) ([d57831a](https://github.com/HushOS/HushOS/commit/d57831a70c0eeb27bff4030c77f02c96f9d8180a))
* **crypto:** keep a first-seen pin for people nobody has checked ([#206](https://github.com/HushOS/HushOS/issues/206)) ([d78682b](https://github.com/HushOS/HushOS/commit/d78682b317054dc5d87c8ad2de514837ddc0708d))
* **crypto:** keep a node's attributes when a client re-saves it ([#226](https://github.com/HushOS/HushOS/issues/226)) ([d389f2a](https://github.com/HushOS/HushOS/commit/d389f2aa474a6ecff7190e15c105b86f1ba3e68d))
* **drive:** draw a file's mark in its type's colour ([#260](https://github.com/HushOS/HushOS/issues/260)) ([8d9fc3a](https://github.com/HushOS/HushOS/commit/8d9fc3a4797a3867dff64855cc1bf5d6ca7d91d3))
* **drive:** give folders a colour ([#232](https://github.com/HushOS/HushOS/issues/232)) ([46ce805](https://github.com/HushOS/HushOS/commit/46ce805857a35ec0f2258a71876ffa158601e772))
* **drive:** give tags the folder colour swatches ([#259](https://github.com/HushOS/HushOS/issues/259)) ([d12141c](https://github.com/HushOS/HushOS/commit/d12141c3b0c7f7176d528cd5f33fb6dd5720fe8b))
* **ios:** adapt the app to iPhone Duo's inner and outer displays ([#233](https://github.com/HushOS/HushOS/issues/233)) ([f42366b](https://github.com/HushOS/HushOS/commit/f42366bae0ed81b2fbc6c43c607ab0cfb17a0633))
* **ios:** join a family without comparing words ([#243](https://github.com/HushOS/HushOS/issues/243)) ([d94ab83](https://github.com/HushOS/HushOS/commit/d94ab83b056bec25241252e2cc94257c7fddc02b))
* **ios:** share with someone as soon as they're added ([#239](https://github.com/HushOS/HushOS/issues/239)) ([89b21b8](https://github.com/HushOS/HushOS/commit/89b21b886303b3d05fa963f9d8f216cf909a58f4))
* **ios:** tint the row whose Info is open beside the list ([#235](https://github.com/HushOS/HushOS/issues/235)) ([2512e89](https://github.com/HushOS/HushOS/commit/2512e89eabb7b36338a6550d999d3048b38cf4d7))
* **mobile:** let folders take a colour on iOS and Android ([#258](https://github.com/HushOS/HushOS/issues/258)) ([9569f0e](https://github.com/HushOS/HushOS/commit/9569f0ef32741b5de9f2b0554632766bbd11e719))
* open invite links in the apps ([#267](https://github.com/HushOS/HushOS/issues/267)) ([1318cbf](https://github.com/HushOS/HushOS/commit/1318cbf6d56ca34e2754f54e57d3f665131faef8))
* **tokens:** make the dark ground true black ([#236](https://github.com/HushOS/HushOS/issues/236)) ([9be67b7](https://github.com/HushOS/HushOS/commit/9be67b7e59464a0c08d8512e1f2644e1f965ae7f))
* **web:** add a dev-only component playground with live controls ([#219](https://github.com/HushOS/HushOS/issues/219)) ([3ab0404](https://github.com/HushOS/HushOS/commit/3ab0404e53ba52835fed85396681544e611eb2d6))
* **web:** give dragging rows the Marks polish ([#263](https://github.com/HushOS/HushOS/issues/263)) ([57d761a](https://github.com/HushOS/HushOS/commit/57d761ae6568ba0dfdbadd081bdb7d6b76cd5049))
* **web:** give Drive's lists the Marks motion ([#261](https://github.com/HushOS/HushOS/issues/261)) ([bb7d4b2](https://github.com/HushOS/HushOS/commit/bb7d4b2b61c87eda227892332d7c2d1bdc7627b0))
* **web:** let people into a family without comparing words ([#231](https://github.com/HushOS/HushOS/issues/231)) ([745fd28](https://github.com/HushOS/HushOS/commit/745fd289c3e15933659dce4ee5e4e1f5e86e3a90))
* **web:** share with someone as soon as they're added ([#222](https://github.com/HushOS/HushOS/issues/222)) ([c4dff12](https://github.com/HushOS/HushOS/commit/c4dff12150807181aa5865c81674aef455dfe48a))


### Bug fixes

* **android:** drop "once approved" from the release notes' Google Play line ([#195](https://github.com/HushOS/HushOS/issues/195)) ([2fcd8c9](https://github.com/HushOS/HushOS/commit/2fcd8c927b603799a452b2524eeacb0e296deab1))
* **billing:** end a family's unpaid plan before a new one is bought ([#188](https://github.com/HushOS/HushOS/issues/188)) ([deb9b12](https://github.com/HushOS/HushOS/commit/deb9b12ff221d8f0aa0cc9dcda1f9928fb6e4b50))
* **billing:** keep the newest Polar reading when reconciles overlap ([#205](https://github.com/HushOS/HushOS/issues/205)) ([efa5e47](https://github.com/HushOS/HushOS/commit/efa5e4724601d31ae7d966fd342a5af3c0827e9f))
* **billing:** revoke a deleted family's plan that Polar bills again ([#189](https://github.com/HushOS/HushOS/issues/189)) ([41cfde5](https://github.com/HushOS/HushOS/commit/41cfde5eb17146caa7b480fcb441d804189d3e2e))
* confirm a folder's new key before re-keying what it holds ([#254](https://github.com/HushOS/HushOS/issues/254)) ([4759ac6](https://github.com/HushOS/HushOS/commit/4759ac6e8e98ebe9a04bed151c7cf5e90cdd143d))
* **crypto:** give every ledger a generation no other ledger holds ([#197](https://github.com/HushOS/HushOS/issues/197)) ([a1cc098](https://github.com/HushOS/HushOS/commit/a1cc0982af998ce481cbd73978280eba5a6187b6))
* **drive:** keep writes off a walk's unconfirmed keys ([#262](https://github.com/HushOS/HushOS/issues/262)) ([b94bd9a](https://github.com/HushOS/HushOS/commit/b94bd9ac2539dbd7cc9535d88055ed0e77486483))
* **ios:** drop a family the server says you were removed from ([#244](https://github.com/HushOS/HushOS/issues/244)) ([15ec7ee](https://github.com/HushOS/HushOS/commit/15ec7ee8a2b96a9fa6a2d90d269728ae7f9c5ff4))
* **ios:** heed resync only on a pull's first page ([#246](https://github.com/HushOS/HushOS/issues/246)) ([ed62c5b](https://github.com/HushOS/HushOS/commit/ed62c5b5076d268b78083d302f483c22fe0fc11b))
* **ios:** name HushOSKit's ServedContactKeys in the tests that also import the core ([#227](https://github.com/HushOS/HushOS/issues/227)) ([81234be](https://github.com/HushOS/HushOS/commit/81234be44bf8d062817b606d2a6b1a87a6658251))
* **mobile:** leave no rollback marks on a phone after sign-out ([#229](https://github.com/HushOS/HushOS/issues/229)) ([c144e03](https://github.com/HushOS/HushOS/commit/c144e033e182e3e1077fcfd99f8a2530a523ed68))
* never revoke a share because a check failed for another reason ([#240](https://github.com/HushOS/HushOS/issues/240)) ([3e9518f](https://github.com/HushOS/HushOS/commit/3e9518f78ebff28ba96fcf6bc75176f93dd0f5eb))
* show a folder once in Recent, not again for what it holds ([#248](https://github.com/HushOS/HushOS/issues/248)) ([70b7855](https://github.com/HushOS/HushOS/commit/70b78558500dafd1b73584508a8fbf190873a5e9))
* show new and changed files in the system Files app without reopening it ([#245](https://github.com/HushOS/HushOS/issues/245)) ([124298e](https://github.com/HushOS/HushOS/commit/124298ebf59647cd8e910736a1282c2cc616b080))
* **web:** draw outline buttons as outlines on the black panel ([#237](https://github.com/HushOS/HushOS/issues/237)) ([7546002](https://github.com/HushOS/HushOS/commit/754600263e01a179364dffcbfd08922d6d515fab))
* **web:** draw the keyboard focus outline again ([#213](https://github.com/HushOS/HushOS/issues/213)) ([fdaa9d3](https://github.com/HushOS/HushOS/commit/fdaa9d3db49481108185fdaaae88ea651081cd86))
* **web:** keep the Markdown preview inside the screen on phones ([#218](https://github.com/HushOS/HushOS/issues/218)) ([6c08297](https://github.com/HushOS/HushOS/commit/6c0829789173e5b9e425f97ff0d0c2e866631104))
* **web:** keep the sign-up code behind "Have a code?" ([#209](https://github.com/HushOS/HushOS/issues/209)) ([e350a94](https://github.com/HushOS/HushOS/commit/e350a944641c090a6f9a4f32bd24b0a12b9086cb))
* **web:** keep toasts at the bottom, in front of the transfers panel ([#223](https://github.com/HushOS/HushOS/issues/223)) ([ec001ee](https://github.com/HushOS/HushOS/commit/ec001ee2feaf25f320c9889858581cff55f7a017))
* **web:** leave nothing of an account in the browser after sign-out ([#224](https://github.com/HushOS/HushOS/issues/224)) ([aea2985](https://github.com/HushOS/HushOS/commit/aea298561db8c29509a2028e6d0e0af10c31a768))
* **web:** name the family plan once, and colour members' plan notices ([#220](https://github.com/HushOS/HushOS/issues/220)) ([6abe10d](https://github.com/HushOS/HushOS/commit/6abe10d3c5c3b260dbb69961e0424df57952fc8d))
* **web:** one section pattern on the family page; rename, cancel and resume a family plan; one Trash list ([#202](https://github.com/HushOS/HushOS/issues/202)) ([6ed4a73](https://github.com/HushOS/HushOS/commit/6ed4a73bd1b49635604158daaed510a31d2864cb))
* **web:** open a re-check on the words, not the email form ([#217](https://github.com/HushOS/HushOS/issues/217)) ([76ed743](https://github.com/HushOS/HushOS/commit/76ed743f1826c02ba15939a5be0e399c464f26bb))
* **web:** raise the chosen segment out of a soft groove so the switch reads ([#221](https://github.com/HushOS/HushOS/issues/221)) ([502f1ec](https://github.com/HushOS/HushOS/commit/502f1ec2b28be1071f67565dfa35e59299d879aa))
* **web:** run the environment and database server plugins ([#255](https://github.com/HushOS/HushOS/issues/255)) ([01bb987](https://github.com/HushOS/HushOS/commit/01bb9879f0c0f061b6aa78dd9a4d259e175765bd))

## [0.10.0](https://github.com/HushOS/HushOS/compare/v0.9.0...v0.10.0) (2026-10-26)


### Features

* **android,ios:** name a device after its phone model ([#142](https://github.com/HushOS/HushOS/issues/142)) ([9ec85c6](https://github.com/HushOS/HushOS/commit/9ec85c6a9d7639ad7013f373d3c0ea27a678de78))
* **android:** show where a family member's storage comes from ([#154](https://github.com/HushOS/HushOS/issues/154)) ([12df5f2](https://github.com/HushOS/HushOS/commit/12df5f25871a24410505c901ce38a7990d8be729))
* call the people you check before sharing Contacts, at /app/contacts ([#192](https://github.com/HushOS/HushOS/issues/192)) ([28f3ec7](https://github.com/HushOS/HushOS/commit/28f3ec72c5aa7db5257e9b549b4a133d355888a1))
* **db:** purge a dissolved family's records after 30 days ([#164](https://github.com/HushOS/HushOS/issues/164)) ([054d290](https://github.com/HushOS/HushOS/commit/054d290f2ac59479749fbc7f8f9715f600b7ed17))
* **drive:** delete a Trash selection forever in one request ([#173](https://github.com/HushOS/HushOS/issues/173)) ([0264843](https://github.com/HushOS/HushOS/commit/026484345ac2dfeb82f2a78a375987acfab60360))
* **drive:** move files between My files and family folders without spending storage ([#140](https://github.com/HushOS/HushOS/issues/140)) ([0564b38](https://github.com/HushOS/HushOS/commit/0564b388b3d6355f69f5a3fed90b3d5015d3c2f6))
* **drive:** trash and restore a selection in one request ([#162](https://github.com/HushOS/HushOS/issues/162)) ([125b101](https://github.com/HushOS/HushOS/commit/125b101073558ddca06890091c8fec484c8985ab))
* **ios:** show where a family member's storage comes from ([#153](https://github.com/HushOS/HushOS/issues/153)) ([59ccc33](https://github.com/HushOS/HushOS/commit/59ccc33dd891a076387378a6a5139593df21dd40))
* **web:** give a family member one view ([#159](https://github.com/HushOS/HushOS/issues/159)) ([7eec97e](https://github.com/HushOS/HushOS/commit/7eec97e01dffb23b2f4beab240c9bec06d6996fc))


### Bug fixes

* **android:** fix what the first samsung test found ([#148](https://github.com/HushOS/HushOS/issues/148)) ([5fc802f](https://github.com/HushOS/HushOS/commit/5fc802f14af65d9354b932ccb3610dd5c587861c))
* **auth:** never sign in as a new device because device storage was busy ([#163](https://github.com/HushOS/HushOS/issues/163)) ([a5e2811](https://github.com/HushOS/HushOS/commit/a5e2811167eb9a2df22fe3cff0874a4071ee4700))
* **billing:** end a dissolved family's plan at its period's end ([#168](https://github.com/HushOS/HushOS/issues/168)) ([ae1f4fe](https://github.com/HushOS/HushOS/commit/ae1f4fefe6ef02fc53f96afd55b85fbbe29fac23))
* **billing:** keep unpaid and incomplete family plans until Polar ends them ([#183](https://github.com/HushOS/HushOS/issues/183)) ([d322806](https://github.com/HushOS/HushOS/commit/d3228069025c11bde5ffd9a0ab15672cca9eabcd))
* **billing:** keep unpaid and paused personal plans until Polar ends them ([#186](https://github.com/HushOS/HushOS/issues/186)) ([68c9fe0](https://github.com/HushOS/HushOS/commit/68c9fe01ceb846463809b222efec6a2be1566d7e))
* **billing:** read every page of a person's plans before deleting their account ([#193](https://github.com/HushOS/HushOS/issues/193)) ([4ffa53f](https://github.com/HushOS/HushOS/commit/4ffa53f0639d15eb3708aca83ceeedfe0bcab38c))
* **db:** give each folder in a batch its own change number ([#177](https://github.com/HushOS/HushOS/issues/177)) ([6a5e25b](https://github.com/HushOS/HushOS/commit/6a5e25bfbc6921b2f534b3c4822623c2901340ec))
* **db:** make the change number index unique ([#179](https://github.com/HushOS/HushOS/issues/179)) ([cd314ca](https://github.com/HushOS/HushOS/commit/cd314cabcd6b3a4328448a8e99f9499d8a5cbcc1))
* **db:** refuse database tests that share another checkout's databases ([#152](https://github.com/HushOS/HushOS/issues/152)) ([1f94874](https://github.com/HushOS/HushOS/commit/1f948741b7a52e40e39d76fe153889a74fc8a8e6))
* **drive:** drop deleted items from every tab's Recent and search ([#170](https://github.com/HushOS/HushOS/issues/170)) ([01bc105](https://github.com/HushOS/HushOS/commit/01bc10577fc84d56ead01a3b0e0e744419b90830))
* **emails:** fill a template in one pass, and refuse a token nothing fills ([#176](https://github.com/HushOS/HushOS/issues/176)) ([cc4c77d](https://github.com/HushOS/HushOS/commit/cc4c77d81245aeb95a4296a8a0bacc7c7c93eff9))
* **emails:** keep placeholders in the plain-text headings fillable ([#174](https://github.com/HushOS/HushOS/issues/174)) ([4870a94](https://github.com/HushOS/HushOS/commit/4870a94e02f7a02f0562e1c17822a8da5b5c630a))
* **emails:** keep the button out of gmail's folded tail ([#143](https://github.com/HushOS/HushOS/issues/143)) ([83aca0c](https://github.com/HushOS/HushOS/commit/83aca0cbc10494c4a865c5f24c8de78ed1c9dbe3))
* **ios:** fix what the first device test found on android, on iphone too ([#149](https://github.com/HushOS/HushOS/issues/149)) ([7500284](https://github.com/HushOS/HushOS/commit/7500284d179f6f135be33b25df23303d9fd56164))
* **ios:** leave nothing of the last session behind when switching ([#150](https://github.com/HushOS/HushOS/issues/150)) ([d31aade](https://github.com/HushOS/HushOS/commit/d31aadefacaf681644e803a4695258a6dfc1f9ad))
* **ios:** let the notice's Undo take taps again ([#158](https://github.com/HushOS/HushOS/issues/158)) ([4c7f7cf](https://github.com/HushOS/HushOS/commit/4c7f7cfadfd5be599e4ee59640732b3db0b3af6e))
* **mobile:** refresh what you share after a restore and after own changes ([#180](https://github.com/HushOS/HushOS/issues/180)) ([db97bb0](https://github.com/HushOS/HushOS/commit/db97bb0206e59efac80c46f7006cead560dd8643))
* **mobile:** stop showing an ended or lapsed plan as the current plan ([#187](https://github.com/HushOS/HushOS/issues/187)) ([ff0abe7](https://github.com/HushOS/HushOS/commit/ff0abe706abd84350f872acf88a953e9b086f1df))
* **mobile:** trash a selection with one refresh and an honest count ([#157](https://github.com/HushOS/HushOS/issues/157)) ([a907850](https://github.com/HushOS/HushOS/commit/a9078509b8603298abdd9efab20bee75c70ba18d))
* **mobile:** trash and restore a selection through the batch routes ([#172](https://github.com/HushOS/HushOS/issues/172)) ([5cf2032](https://github.com/HushOS/HushOS/commit/5cf20323030d43d03a10e92edf80ee692d0d8a14))
* **web:** check a family tier before making the family, and come back from checkout to it ([#165](https://github.com/HushOS/HushOS/issues/165)) ([0cbb785](https://github.com/HushOS/HushOS/commit/0cbb7858101bf467bbcc5c266c8d9cd7c513ec16))
* **web:** hold the screen still while signing in and out ([#147](https://github.com/HushOS/HushOS/issues/147)) ([0bcf6da](https://github.com/HushOS/HushOS/commit/0bcf6daee610875882446686cd93f9e6b056c4cc))
* **web:** keep safari from freezing on page load in the ssr query stream ([#156](https://github.com/HushOS/HushOS/issues/156)) ([cd36267](https://github.com/HushOS/HushOS/commit/cd362671a039743cab0b172e9fe4cd2f25821b48))
* **web:** let browser storage recover from closed, deleted and late connections ([#160](https://github.com/HushOS/HushOS/issues/160)) ([ea6aa8a](https://github.com/HushOS/HushOS/commit/ea6aa8a3422626e160a07123d476b39d421a0211))
* **web:** open the drive in one step, with no marks on empty states ([#151](https://github.com/HushOS/HushOS/issues/151)) ([b682c67](https://github.com/HushOS/HushOS/commit/b682c67a023cbe28ff86b5a5696f15f623ee61ea))
* **web:** preload the rupee sign's font where prices are in rupees ([#182](https://github.com/HushOS/HushOS/issues/182)) ([5c3c36a](https://github.com/HushOS/HushOS/commit/5c3c36a58ee5b976d3e41ed5c8b422891926cc99))
* **web:** put a roadmap item's link after its title, clear of the rail ([#191](https://github.com/HushOS/HushOS/issues/191)) ([d62b78d](https://github.com/HushOS/HushOS/commit/d62b78d379b172faab800027003155a564dcdbd8))
* **web:** refresh what you share after a trash or restore ([#178](https://github.com/HushOS/HushOS/issues/178)) ([35ee208](https://github.com/HushOS/HushOS/commit/35ee20809a147e90cbefd44b9abf375b516ea910))
* **web:** retry a stopped key-change walk on a schedule renders can't move ([#171](https://github.com/HushOS/HushOS/issues/171)) ([f9e89f6](https://github.com/HushOS/HushOS/commit/f9e89f672bb2d2f037d68eb8f41a3e99bb49078e))
* **web:** show trashing as it happens and stop reopening each node ([#155](https://github.com/HushOS/HushOS/issues/155)) ([a709b4c](https://github.com/HushOS/HushOS/commit/a709b4c230843b8673f109b0e01aab5d6acee11a))

## 0.9.0 (2026-10-19)


### Features

* **billing:** end a personal plan when its owner's files join a family ([#129](https://github.com/HushOS/HushOS/issues/129)) ([3f3b659](https://github.com/HushOS/HushOS/commit/3f3b6590a7b7314f517e4b9c05384ee10f293fee))
* **billing:** offer families three plans sized like the personal tiers ([#65](https://github.com/HushOS/HushOS/issues/65)) ([4fb6c70](https://github.com/HushOS/HushOS/commit/4fb6c70cff027e0091a24b12f001739420f360b1))
* **billing:** refund what a customer's balance paid on their earlier card orders ([#134](https://github.com/HushOS/HushOS/issues/134)) ([0847680](https://github.com/HushOS/HushOS/commit/084768085882eff4c690e6427c423857d5f77a93))
* **crypto:** give the native core the family device record and pins ([#75](https://github.com/HushOS/HushOS/issues/75)) ([0d48ccb](https://github.com/HushOS/HushOS/commit/0d48ccb81e27eea155520726871217c9c3dadc79))
* **crypto:** give the native core the family join and successor consent ([#81](https://github.com/HushOS/HushOS/issues/81)) ([32dc072](https://github.com/HushOS/HushOS/commit/32dc072b6fd8014349ff378669809617173e535d))
* **crypto:** give the native core the family manager calls ([#103](https://github.com/HushOS/HushOS/issues/103)) ([b874b87](https://github.com/HushOS/HushOS/commit/b874b87c06b43e55c84bf85884b7c98a3c6bec81))
* **crypto:** let the native core re-key family folders and judge them ([#66](https://github.com/HushOS/HushOS/issues/66)) ([69cc82e](https://github.com/HushOS/HushOS/commit/69cc82ec41f4ea61ea51fc0820c251ca513113ca))
* **crypto:** open settings and family folder self-grants in the native core ([#107](https://github.com/HushOS/HushOS/issues/107)) ([5716d94](https://github.com/HushOS/HushOS/commit/5716d94f035ffd84f8542e86aa8908e33eaa7a38))
* **db:** keep each account in at most one family ([#109](https://github.com/HushOS/HushOS/issues/109)) ([5b54bed](https://github.com/HushOS/HushOS/commit/5b54bed898965b09293f2b325f251d1063d753fb))
* **db:** pool a family member's own files with the family folders ([#126](https://github.com/HushOS/HushOS/issues/126)) ([3b031cf](https://github.com/HushOS/HushOS/commit/3b031cf4f3895c765148ccde2b4f9b887b6c3c9b))
* **drive:** upload saved copies from memory, never from a Blob ([#115](https://github.com/HushOS/HushOS/issues/115)) ([0e83e70](https://github.com/HushOS/HushOS/commit/0e83e7009041b0523c0ad75cdb65b7328293ab60))
* **ios:** join a family from an invitation ([#125](https://github.com/HushOS/HushOS/issues/125)) ([f778370](https://github.com/HushOS/HushOS/commit/f778370d63521204814dc447696b559c029855e2))
* **ios:** open family folders read only ([#90](https://github.com/HushOS/HushOS/issues/90)) ([0a5d09a](https://github.com/HushOS/HushOS/commit/0a5d09afd34d84147b2a40aab35b25efff993ebc))
* **ios:** write to family folders through the area ledger ([#121](https://github.com/HushOS/HushOS/issues/121)) ([c1398f6](https://github.com/HushOS/HushOS/commit/c1398f661b3a1b413360af832dbb9c90eff37c96))
* **web:** draw the roadmap as a timeline ([#88](https://github.com/HushOS/HushOS/issues/88)) ([560da16](https://github.com/HushOS/HushOS/commit/560da16ac97c04a51b2becc927a2093be2b31b1c))
* **web:** give a family member one place for their family ([#112](https://github.com/HushOS/HushOS/issues/112)) ([d0c5213](https://github.com/HushOS/HushOS/commit/d0c52139a35bded9557478f6624abe50472bda53))
* **web:** give the roadmap the site's dithered covers ([#83](https://github.com/HushOS/HushOS/issues/83)) ([08be36f](https://github.com/HushOS/HushOS/commit/08be36fd614d646f9034ccbbff3a5a4f0872ab88))
* **web:** offer large files in the viewer through one card ([#105](https://github.com/HushOS/HushOS/issues/105)) ([5c4ce0d](https://github.com/HushOS/HushOS/commit/5c4ce0dee1b036299f10a33eeb331edf9497ee85))
* **web:** open JSON files as a tree in the viewer ([#100](https://github.com/HushOS/HushOS/issues/100)) ([e0d0f81](https://github.com/HushOS/HushOS/commit/e0d0f8179d75e7c48c959783e168badd2c91f85f))
* **web:** publish a roadmap that changes in the pull request that ships ([#82](https://github.com/HushOS/HushOS/issues/82)) ([10a1a99](https://github.com/HushOS/HushOS/commit/10a1a999c63c6230cae069c95f588c55114a4748))
* **web:** warn when a family's member list names a folder it doesn't own ([#79](https://github.com/HushOS/HushOS/issues/79)) ([c7a2168](https://github.com/HushOS/HushOS/commit/c7a21685bfb7630f37c652d1c90c431401786c13))


### Bug fixes

* **billing:** reopen refunds that fail after they landed ([#136](https://github.com/HushOS/HushOS/issues/136)) ([435fbe5](https://github.com/HushOS/HushOS/commit/435fbe5a3f3c69de4a055f1fd048c23efc7238b4))
* **crypto:** let an upload wait while a family's new keys arrive ([#70](https://github.com/HushOS/HushOS/issues/70)) ([40b5e46](https://github.com/HushOS/HushOS/commit/40b5e46d7b42f1513d3ca6bef6a530a4257a20d7))
* **crypto:** rewrap family self-grants as the family's in a master-key rotation ([#110](https://github.com/HushOS/HushOS/issues/110)) ([2ada387](https://github.com/HushOS/HushOS/commit/2ada387d5f62a45a2d144e0e3516fee39fb9d2f1))
* **db:** count a family's pool part by part in whole GiB in every check ([#131](https://github.com/HushOS/HushOS/issues/131)) ([a802d81](https://github.com/HushOS/HushOS/commit/a802d81cfb36c1642a954b90e4c975943cfb2274))
* **drive:** give each download reader its own key in the worker ([#119](https://github.com/HushOS/HushOS/issues/119)) ([5c43d91](https://github.com/HushOS/HushOS/commit/5c43d91c2354fb810e93bae5b4e945818b8f5779))
* **drive:** refuse shares and links in family folders on the server ([#68](https://github.com/HushOS/HushOS/issues/68)) ([7dce584](https://github.com/HushOS/HushOS/commit/7dce58420e3056e4e1ed9a3f7ea30c5d529b5186))
* **emails:** keep the logo visible when gmail inverts dark mode ([#138](https://github.com/HushOS/HushOS/issues/138)) ([e628f11](https://github.com/HushOS/HushOS/commit/e628f11ad82734b6da248f69f40d34eeddf71b27))
* **ios:** focus the join code after Compare again, and say a removal once ([#127](https://github.com/HushOS/HushOS/issues/127)) ([5d8365b](https://github.com/HushOS/HushOS/commit/5d8365bd7959a5535c69dcad308097e3add26ca4))
* **web:** clear a removed device's keys even when the stash wipe fails ([#114](https://github.com/HushOS/HushOS/issues/114)) ([de5d9d2](https://github.com/HushOS/HushOS/commit/de5d9d244b2c131e6a95490f29ad9115d8b64877))
* **web:** finish the family polish from the screenshot review ([#80](https://github.com/HushOS/HushOS/issues/80)) ([04ceb67](https://github.com/HushOS/HushOS/commit/04ceb674e5582cb07fa243f5eed14e8f289e46f5))
* **web:** fit list columns to the list, keeping who can open longest ([#77](https://github.com/HushOS/HushOS/issues/77)) ([5dbf63f](https://github.com/HushOS/HushOS/commit/5dbf63fa8d6a5792b6c0cad01660a8d564e185cc))
* **web:** fix what the screen review found in families, the viewer and Drive ([#117](https://github.com/HushOS/HushOS/issues/117)) ([e88feef](https://github.com/HushOS/HushOS/commit/e88feef5ee5bdde02e785ec9dc1d804ca75dac18))
* **web:** fold the app sidebar to its icon rail on tablets ([#101](https://github.com/HushOS/HushOS/issues/101)) ([6c562d6](https://github.com/HushOS/HushOS/commit/6c562d66fe8402f92064b12705a67798f5376f24))
* **web:** keep a family folder open when its write state changes ([#99](https://github.com/HushOS/HushOS/issues/99)) ([5a23b9d](https://github.com/HushOS/HushOS/commit/5a23b9d7626eb7466984bb314603eabf480b8687))
* **web:** keep a family's page while a new member list syncs ([#92](https://github.com/HushOS/HushOS/issues/92)) ([c868fef](https://github.com/HushOS/HushOS/commit/c868fef5a0c5acfa23b156e9555d2af544e495bd))
* **web:** keep the selection bar off the info panel and call created added ([#76](https://github.com/HushOS/HushOS/issues/76)) ([280a6ca](https://github.com/HushOS/HushOS/commit/280a6ca1da03872b2c12133b5f7b0326483d7b30))
* **web:** let people into a family that deleted a folder ([#102](https://github.com/HushOS/HushOS/issues/102)) ([f9156c3](https://github.com/HushOS/HushOS/commit/f9156c331948c46a4f2aad6b083a924485d7f14c))
* **web:** line checkboxes up with the first line of their label ([#133](https://github.com/HushOS/HushOS/issues/133)) ([f2257f0](https://github.com/HushOS/HushOS/commit/f2257f002c8edf7b7b393914981136db36d06b12))
* **web:** refresh an open versions dialog when a new version lands ([#78](https://github.com/HushOS/HushOS/issues/78)) ([f60825b](https://github.com/HushOS/HushOS/commit/f60825bb1476fa30ce2470c71db46373aeb8b18a))
* **web:** render dither marks into the page's HTML so the roadmap stops repainting ([#113](https://github.com/HushOS/HushOS/issues/113)) ([89556de](https://github.com/HushOS/HushOS/commit/89556deab49e88e4193aa0a6a888c71dbef870a5))
* **web:** say family plans hold up to 20 people and price yearly plans in whole months ([#98](https://github.com/HushOS/HushOS/issues/98)) ([2b8fcdc](https://github.com/HushOS/HushOS/commit/2b8fcdc531717ba05d7430243f1ffb5700261e39))
* **web:** say when hushos can't be reached and let managers compare again ([#74](https://github.com/HushOS/HushOS/issues/74)) ([c2ce133](https://github.com/HushOS/HushOS/commit/c2ce133cd94bf31366a4908b3f0e062873d44077))
* **web:** say who wrote a former member's file and calm a misheard word ([#63](https://github.com/HushOS/HushOS/issues/63)) ([73195b6](https://github.com/HushOS/HushOS/commit/73195b6304c914e64c0d976407eb7da4799bcadc))
* **web:** seal what Save a copy stashes on the device ([#108](https://github.com/HushOS/HushOS/issues/108)) ([c2fe4f6](https://github.com/HushOS/HushOS/commit/c2fe4f63ea50c25f269ab568ca46ac16a86eeb2d))
* **web:** tell people to try again while a key change finishes ([#71](https://github.com/HushOS/HushOS/issues/71)) ([2b7106e](https://github.com/HushOS/HushOS/commit/2b7106e8fb7ebb780bc82d179f3d406689f6ce4b))


### Performance

* **web:** paint code colour over the text instead of one element per token ([#130](https://github.com/HushOS/HushOS/issues/130)) ([47464bc](https://github.com/HushOS/HushOS/commit/47464bcd3a71e864da981756ab6db2a772cb5de2))
