// SPDX-License-Identifier: MIT
pragma solidity ^0.8.19;

/// @title LiteForge Duel Arena — Dragon UR NFT (LitVM LiteForge testnet, chain 4441)
/// @notice Separate ERC-721 ONLY for the 3 Dragonforge Ascendant UR dragons
///         (aurelion, voidragon, voltragon). The original 6-UR contract
///         (LiteForgeDuelNFT) and its existing tokens are untouched.
///         Minting is FREE (non-payable, value must be 0; the player only
///         pays testnet gas) and only possible with a one-time voucher
///         signed by the game server signer. The voucher binds: this
///         contract, chain id, player wallet, cardId, nonce, expiry.
///         There is NO owner drain/withdraw/pause function: the owner can
///         only rotate the voucher signer and the metadata base URI.
///         Player assets can never be taken by the owner.
///         BURN: only the token's own owner (msg.sender == ownerOf) may
///         burn; approved addresses and operators can NOT burn. Burning
///         is permanent and irreversible (in-game AEGIS payout is handled
///         server-side against the Burned event / burn tx, once per token).
/// @notice Supply semantics: `totalMinted` only ever increases and is the
///         source of tokenIds, so a burned tokenId is NEVER reused.
///         `burnedCount` counts burned tokens. `totalSupply()` returns
///         the number of tokens currently in existence
///         (totalMinted - burnedCount).
contract LiteForgeMechaNFT {
    string public name = "LiteForge Mecha UR";
    string public symbol = "LFMECHA";
    address public owner;
    address public signer;
    string public baseURI;
    uint256 public totalMinted;
    uint256 public burnedCount;

    mapping(address => uint256) private _balances;
    mapping(uint256 => address) private _owners;
    mapping(uint256 => address) private _tokenApprovals;
    mapping(address => mapping(address => bool)) private _operatorApprovals;
    mapping(uint256 => string) private _tokenCard;
    mapping(bytes32 => bool) public usedNonces;
    mapping(bytes32 => bool) public validCards;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Approval(address indexed owner_, address indexed approved, uint256 indexed tokenId);
    event ApprovalForAll(address indexed owner_, address indexed operator, bool approved);
    event Minted(address indexed to, uint256 indexed tokenId, string cardId, uint256 nonce);
    event Burned(address indexed owner, uint256 indexed tokenId, string cardId);
    event SignerChanged(address indexed oldSigner, address indexed newSigner);
    event BaseURIChanged(string newBaseURI);

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    constructor(address signer_, string memory baseURI_) {
        require(signer_ != address(0), "zero signer");
        owner = msg.sender;
        signer = signer_;
        baseURI = baseURI_;
        validCards[keccak256(bytes("aegisprime"))] = true;
        validCards[keccak256(bytes("voidreaper"))] = true;
        validCards[keccak256(bytes("stormtitan"))] = true;
    }

    // ---- owner admin (signer / metadata only, no asset access) ----
    function setSigner(address signer_) external onlyOwner {
        require(signer_ != address(0), "zero signer");
        emit SignerChanged(signer, signer_);
        signer = signer_;
    }

    function setBaseURI(string memory baseURI_) external onlyOwner {
        baseURI = baseURI_;
        emit BaseURIChanged(baseURI_);
    }

    // ---- voucher mint ----
    /// @notice Digest the server signs (EIP-191 over this 32-byte hash).
    function voucherDigest(address to, string memory cardId, uint256 nonce, uint256 expiry)
        public view returns (bytes32)
    {
        return keccak256(abi.encodePacked(
            address(this), block.chainid, to, keccak256(bytes(cardId)), nonce, expiry));
    }

    function mintWithVoucher(
        address to,
        string calldata cardId,
        uint256 nonce,
        uint256 expiry,
        bytes calldata signature
    ) external returns (uint256 tokenId) {
        require(to != address(0), "zero to");
        require(validCards[keccak256(bytes(cardId))], "unknown card");
        require(block.timestamp <= expiry, "voucher expired");
        bytes32 nonceKey = keccak256(abi.encodePacked(to, nonce));
        require(!usedNonces[nonceKey], "nonce used");
        require(_recoverVoucher(to, cardId, nonce, expiry, signature) == signer,
            "bad voucher signer");
        usedNonces[nonceKey] = true;
        tokenId = _mint(to, cardId);
        emit Minted(to, tokenId, cardId, nonce);
    }

    function _recoverVoucher(address to, string calldata cardId, uint256 nonce,
        uint256 expiry, bytes calldata signature) internal view returns (address) {
        require(signature.length == 65, "bad signature length");
        bytes32 r; bytes32 s; uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        require(v == 27 || v == 28, "bad v");
        require(uint256(s) <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0, "bad s");
        bytes32 digest = voucherDigest(to, cardId, nonce, expiry);
        bytes32 ethHash = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest));
        address recovered = ecrecover(ethHash, v, r, s);
        require(recovered != address(0), "bad voucher signer");
        return recovered;
    }

    function _mint(address to, string calldata cardId) internal returns (uint256 tokenId) {
        totalMinted += 1;
        tokenId = totalMinted;
        _owners[tokenId] = to;
        _balances[to] += 1;
        _tokenCard[tokenId] = cardId;
        emit Transfer(address(0), to, tokenId);
    }

    /// @notice Tokens currently in existence (minted minus burned).
    function totalSupply() external view returns (uint256) {
        return totalMinted - burnedCount;
    }

    // ---- burn (owner of the token only, permanent) ----
    /// @notice Burn your own dragon NFT. Only msg.sender == ownerOf(tokenId)
    ///         may burn — approvals/operators do NOT grant burn rights, and
    ///         the contract owner has no power over player tokens.
    function burn(uint256 tokenId) external {
        address o = ownerOf(tokenId);
        require(msg.sender == o, "only token owner can burn");
        string memory cardId = _tokenCard[tokenId];
        delete _tokenApprovals[tokenId];
        delete _owners[tokenId];
        delete _tokenCard[tokenId];
        _balances[o] -= 1;
        burnedCount += 1;
        emit Transfer(o, address(0), tokenId);
        emit Burned(o, tokenId, cardId);
    }

    // ---- ERC-721 views ----
    function balanceOf(address owner_) external view returns (uint256) {
        require(owner_ != address(0), "zero owner");
        return _balances[owner_];
    }

    function ownerOf(uint256 tokenId) public view returns (address) {
        address o = _owners[tokenId];
        require(o != address(0), "nonexistent token");
        return o;
    }

    function cardOf(uint256 tokenId) external view returns (string memory) {
        require(_owners[tokenId] != address(0), "nonexistent token");
        return _tokenCard[tokenId];
    }

    function tokenURI(uint256 tokenId) external view returns (string memory) {
        require(_owners[tokenId] != address(0), "nonexistent token");
        return string(abi.encodePacked(baseURI, _tokenCard[tokenId], ".json"));
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        require(_owners[tokenId] != address(0), "nonexistent token");
        return _tokenApprovals[tokenId];
    }

    function isApprovedForAll(address owner_, address operator) external view returns (bool) {
        return _operatorApprovals[owner_][operator];
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 // ERC165
            || interfaceId == 0x80ac58cd // ERC721
            || interfaceId == 0x5b5e139f; // ERC721Metadata
    }

    // ---- ERC-721 transfers / approvals ----
    function approve(address to, uint256 tokenId) external {
        address o = ownerOf(tokenId);
        require(to != o, "approve to owner");
        require(msg.sender == o || _operatorApprovals[o][msg.sender], "not authorized");
        _tokenApprovals[tokenId] = to;
        emit Approval(o, to, tokenId);
    }

    function setApprovalForAll(address operator, bool approved) external {
        require(operator != msg.sender, "approve self");
        _operatorApprovals[msg.sender][operator] = approved;
        emit ApprovalForAll(msg.sender, operator, approved);
    }

    function transferFrom(address from, address to, uint256 tokenId) public {
        require(_isAuthorized(from, tokenId), "not authorized");
        require(ownerOf(tokenId) == from, "not owner");
        require(to != address(0), "zero to");
        delete _tokenApprovals[tokenId];
        _balances[from] -= 1;
        _balances[to] += 1;
        _owners[tokenId] = to;
        emit Transfer(from, to, tokenId);
    }

    function safeTransferFrom(address from, address to, uint256 tokenId) external {
        safeTransferFrom(from, to, tokenId, "");
    }

    function safeTransferFrom(address from, address to, uint256 tokenId, bytes memory data) public {
        transferFrom(from, to, tokenId);
        if (to.code.length > 0) {
            (bool ok, bytes memory ret) = to.call(
                abi.encodeWithSignature("onERC721Received(address,address,uint256,bytes)",
                    msg.sender, from, tokenId, data));
            require(ok && ret.length == 32 &&
                abi.decode(ret, (bytes4)) == 0x150b7a02, "unsafe recipient");
        }
    }

    function _isAuthorized(address from, uint256 tokenId) internal view returns (bool) {
        return msg.sender == from
            || _tokenApprovals[tokenId] == msg.sender
            || _operatorApprovals[from][msg.sender];
    }
}
